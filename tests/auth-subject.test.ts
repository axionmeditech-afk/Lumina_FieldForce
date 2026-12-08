import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import ts from 'typescript';
import express from 'express';
import { registerAuthRoutes } from '../server/routes/auth.routes';
import { assertAuthSubject, isDirectAuthSubject } from '../server/services/auth-subject';

function dbFixture() {
  return {query:async(sql:string,params:string[])=>{
    if(sql.includes('lff_identity_resolutions')) return [[]];
    const rows:any[]=sql.includes('nmy5_user') ? [{rowid:51,email:'same@example.test'}]
      : sql.includes('lff_users') ? [{id:'old-app',email:'same@example.test'}] : [];
    return [rows.filter(row=>sql.includes('LOWER(TRIM(email))') ? row.email===params[0] : params.includes(String(row.rowid ?? row.id)))];
  }} as any;
}

test('auth subject accepts exact/numeric aliases or mutually verified historical evidence, never just the same email',async()=>{
  await assertAuthSubject('dolibarr_51','51');
  await assertAuthSubject('old-app','51',dbFixture());
  await assertAuthSubject('51','old-app',dbFixture());
  await assert.rejects(assertAuthSubject('52','51',dbFixture()),/no longer matches/);
  await assert.rejects(assertAuthSubject('old-app','51'),/no longer matches/);
  await assert.rejects(assertAuthSubject(undefined,'51'),/no longer matches/);
  await assert.rejects(assertAuthSubject('old-app','51',{query:async()=>{throw Error('offline');}} as any),/offline/);
});

test('auth/me rejects a different cached owner without returning or revoking either profile; retries after outage',async()=>{
  let candidate='52',subject='51',mysql=false,offline=false,revocations=0;
  const app=express();
  registerAuthRoutes(app,{
    requireAuth:(req:any,_res:any,next:any)=>{req.auth={sub:subject,email:'same@example.test',deviceId:'phone'};next();},
    requireRoles:()=> (_req:any,_res:any,next:any)=>next(),
    readActiveAuthSession:async()=>({deviceId:'phone'}),normalizeDeviceIdInput:(v:any)=>v,
    initAuthUsersStore:async()=>{},syncAuthUserCacheForEmail:async()=>({user:{id:candidate,email:'same@example.test'}}),
    isMySqlStateEnabled:()=>mysql,getMySqlPool:async()=>{if(offline) throw Error('offline');return dbFixture();},
    resolveApprovalStatus:()=> 'approved',deactivateAuthSession:async()=>{revocations++;},
  });
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert(address&&typeof address!=='string');
  const request=()=>fetch(`http://127.0.0.1:${address.port}/api/auth/me`);
  try {
    let response=await request();assert.equal(response.status,409);assert.equal((await response.json()).user,undefined);
    candidate='51';response=await request();assert.equal(response.status,200);assert.equal((await response.json()).user.id,'51');
    subject='old-app';mysql=true;offline=true;assert.equal((await request()).status,503);
    offline=false;response=await request();assert.equal(response.status,200);assert.equal((await response.json()).user.id,'51');
    assert.equal(revocations,0);
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('HTTP and WebSocket workspace resolvers reject a different email-cache owner; missing cache grants no default workspace',async()=>{
  const source=ts.createSourceFile('routes.ts',readFileSync('server/routes.ts','utf8'),ts.ScriptTarget.Latest,true);
  const names=['getRequestUser','resolveRequestCompanyId','resolveAuthPayloadCompanyId'];
  const body=names.map(name=>{const node=source.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text===name);assert(node);return node.getText(source);}).join('\n');
  let user:any={id:'52',companyId:'private-office'};
  const module={exports:{} as any};
  runInNewContext(transformSync(body+`\nmodule.exports={${names.join(',')}};`,{loader:'ts',format:'cjs'}).code,{
    module,exports:module.exports,Date,assertAuthSubject,isDirectAuthSubject,
    normalizeEmailKey:(v:any)=>String(v||'').toLowerCase(),normalizeWhitespace:(v:any)=>String(v||'').trim(),
    getAuthUserByIdentifier:()=>user ? {user}:null,syncAuthUserCacheForEmail:async()=>user ? {user}:null,isMySqlStateEnabled:()=>false,
    getVerifiedRequestUser:()=>null,getAuthRecordForSubject:async()=>user?{user}:null,
  });
  const auth={sub:'51',email:'same@example.test',role:'employee'}, req={auth};
  assert.equal(module.exports.getRequestUser(req).companyId,'');
  await assert.rejects(module.exports.resolveRequestCompanyId(req),/no longer matches/);
  await assert.rejects(module.exports.resolveAuthPayloadCompanyId(auth),/no longer matches/);
  user=null;
  assert.equal(await module.exports.resolveRequestCompanyId(req),null);
  assert.equal(await module.exports.resolveAuthPayloadCompanyId(auth),null);
  user={id:'dolibarr_51',companyId:'own-office'};
  assert.equal(module.exports.getRequestUser(req).companyId,'own-office');
  assert.equal(await module.exports.resolveRequestCompanyId(req),'own-office');
});
