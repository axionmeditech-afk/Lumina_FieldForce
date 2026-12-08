import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import {once} from 'node:events';
import {registerAuthRoutes} from '../server/routes/auth.routes';
import {AuthFlowError} from '../server/services/auth-registration';
import {parseCredentialDecision} from '../server/services/credential-recovery';
import {writeAccountCredential,accountGeneration} from '../server/services/account-credentials';
import {screenHarness,nodes} from './helpers/screen-harness';
import {authRuntime} from './helpers/auth-runtime';

const decision={requestId:'decision-fixture-1234',generation:'a'.repeat(64),expectedVersion:null,password:'StrongPassword12!',reason:'Owner verified in test',confirmed:true};
test('credential recovery requires exact account, evidence, confirmation and strong password',()=>{
  assert.equal(parseCredentialDecision('51',decision).userId,'51');
  for(const change of [{confirmed:false},{password:'short'},{password:'alllowercaseonly'},{reason:'x'},{generation:'old'},{expectedVersion:''}])assert.throws(()=>parseCredentialDecision('51',{...decision,...change}));
  for(const id of ['email@test','dolibarr_51','access_request'])assert.throws(()=>parseCredentialDecision(id,decision));
});
test('account generation distinguishes reused IDs; non-scrypt credentials never enter owned store',async()=>{
  assert.notEqual(accountGeneration({rowid:51,datec:'2026-01-01'}),accountGeneration({rowid:51,datec:'2026-01-02'}));
  let writes=0;const conn={execute:async()=>{writes++;}} as any;
  for(const hash of ['plaintext','scrypt$fake','scrypt-v1$fake','a'.repeat(32)])await assert.rejects(writeAccountCredential(conn,{rowid:51},hash,'test'));
  assert.equal(writes,0);
});
test('credential recovery UI keeps one retry ID, clears sensitive draft on success and never saves without confirmation',async()=>{
  const calls:any[]=[];let fail=true;
  const h=screenHarness('components/CredentialRecoveryPanel.tsx','CredentialRecoveryPanel','  const field=',
    'load,save,close,setPassword,setReason,setConfirmed,password,reason,preview,message',{
      previewUserCredentialRemote:async()=>({userId:'51',login:'worker',email:'worker@test',generation:'a'.repeat(64),version:null}),
      recoverUserCredentialRemote:async(_id:string,input:any)=>{calls.push(input);if(fail)throw Error('offline');return {replayed:false};},
    });
  h.props.userId='51';h.render();h.effects();await h.panel.load();h.render();
  h.panel.setPassword(decision.password);h.panel.setReason(decision.reason);h.render();await h.panel.save();assert.equal(calls.length,0);
  h.panel.setConfirmed(true);h.render();await h.panel.save();h.render();assert.equal(h.panel.message,'offline');
  fail=false;await h.panel.save();h.render();assert.equal(calls.length,2);assert.equal(calls[0].requestId,calls[1].requestId);
  assert.equal(h.panel.password,'');assert.equal(h.panel.reason,'');assert.equal(h.panel.preview,null);
  assert(nodes(h.render()).some(node=>node.props.accessibilityLiveRegion==='polite'));h.dispose();
});
test('unmounted recovery ignores late preview and successful response; cancellation clears the password',async()=>{
  let finish!:(value:any)=>void;
  const h=screenHarness('components/CredentialRecoveryPanel.tsx','CredentialRecoveryPanel','  const field=',
    'load,close,setPassword,password,preview', {previewUserCredentialRemote:()=>new Promise(resolve=>{finish=resolve;})});
  h.props.userId='51';h.render();h.effects();h.panel.setPassword('secret');h.render();h.panel.close();h.render();assert.equal(h.panel.password,'');
  const pending=h.panel.load();h.dispose();finish({userId:'51'});await pending;h.render();assert.equal(h.panel.preview,null);
});
test('login validates the verified credential version inside the account lock before replacing a session',async()=>{
  const user={id:'51'},versions=new WeakMap([[user,'old-version']]);const order:string[]=[];
  const runtime=authRuntime(['issueDeviceScopedAuthToken'],{
    ensureAuthSessionsTableInMySql:async()=>{},ensureAccountControlTables:async()=>{},getMySqlPool:async()=>({}),
    withAttendanceLock:async(_id:string,work:any)=>{order.push('lock');return work();},attendanceConnection:{getStore:()=>({})},
    authenticatedCredentialVersions:versions,assertCredentialVersion:async()=>{order.push('version');throw Error('changed');},
    deactivateAuthSession:async()=>{order.push('revoke');},
  });
  await assert.rejects(runtime.issueDeviceScopedAuthToken(user,'phone',{replace:true}),/changed/);
  assert.deepEqual(order,['lock','version']);
});

async function authHttp(overrides:any,work:(post:(path:string,body:any,headers?:Record<string,string>)=>Promise<Response>)=>Promise<void>) {
  const app=express();app.use(express.json());
  registerAuthRoutes(app,{
    requireAuth:(req:any,_res:any,next:any)=>{req.auth={sub:'1',role:'admin'};next();},requireRoles:()=> (_req:any,_res:any,next:any)=>next(),
    normalizeEmail:(v:string)=>v.trim().toLowerCase(),normalizeRole:(v:string)=>v||'employee',normalizeCompanyName:(v:string)=>v,
    normalizeWhitespace:(v:string)=>v.trim(),normalizeLoginKey:(v:string)=>v,normalizeCompanyIds:(v:any)=>Array.isArray(v)?v:[],
    firstString:(v:any)=>String(v||''),hasAnyApprovedAdmin:async()=>true,checkAuthUserForSignup:async()=>null,
    isMySqlStateEnabled:()=>true,resolveApprovalStatus:(r:any)=>r.approvalStatus,
    buildUserFromRegistration:(v:any)=>({...v,id:'temporary'}),hashPassword:()=> 'hashed',hashLegacyDolibarrPassword:()=> 'legacy',
    getLatestPendingAccessRequestByEmailFromMySql:async()=>null,accessRequestsById:new Map(),
    setAuthUserRecord:()=>{throw Error('must not publish failed account');},randomUUID:()=> 'request-fixture-id',toPublicAccessRequest:(r:any)=>({id:r.id,status:r.status}),
    DEFAULT_COMPANY_NAME:'Fixture',getCompanyIdFromName:()=> 'fixture',buildLoginFromEmailAndName:()=> 'fixture',
    ...overrides,
  });
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const addr=server.address();assert(addr&&typeof addr!=='string');
  try {await work((path,body,headers={})=>fetch(`http://127.0.0.1:${addr.port}${path}`,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)}));}
  finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
}
const signup={name:'Fixture',email:'fixture@example.test',password:'StrongPassword12!',companyName:'Fixture',role:'employee'};
test('signup and admin creation HTTP publish no cache or email secret after transaction failure',async()=>{
  let attempts=0;const cached=new Map();
  await authHttp({accessRequestsById:cached,authRegistration:{create:async()=>{attempts++;throw Error('SQL private details');}},
    persistSecurePasswordHash:()=>{throw Error('must not write email-keyed password');}},async post=>{
    for(const path of ['/api/auth/access-request','/api/admin/create-admin']) {
      const response=await post(path,signup);assert.equal(response.status,503);const body=await response.json();assert.equal(body.code,'AUTH_WRITE_UNAVAILABLE');assert(!body.message.includes('SQL'));
    }
  });assert.equal(attempts,2);assert.equal(cached.size,0);
});
test('approval HTTP uses one transaction, ignores invented company profiles and keeps cache unchanged on conflict',async()=>{
  let seen:any;const cached=new Map([['req',{id:'req',status:'pending'}]]);
  await authHttp({accessRequestsById:cached,authRegistration:{review:async(actor:string,id:string,input:any)=>{seen={actor,id,input};throw new AuthFlowError(409,'REQUEST_REVIEWED','Reload the request.');}}},async post=>{
    const response=await post('/api/admin/access-requests/req/review',{action:'approved',role:'employee',companyIds:['fake'],companyProfiles:[{id:'fake'}]});
    assert.equal(response.status,409);assert.equal((await response.json()).code,'REQUEST_REVIEWED');
  });assert.equal(seen.actor,'1');assert.deepEqual(seen.input.companyIds,['fake']);assert.equal(seen.input.companyProfiles,undefined);assert.equal(cached.get('req')?.status,'pending');
});
test('bootstrap HTTP binds the committed credential version before publishing a session',async()=>{
  const before=process.env.INITIAL_ADMIN_SETUP_TOKEN;process.env.INITIAL_ADMIN_SETUP_TOKEN='fixture-bootstrap-token-at-least-24';const order:string[]=[];
  try {await authHttp({hasAnyApprovedAdmin:async()=>false,
    authRegistration:{create:async(record:any,_company:string,options:any)=>{assert.equal(options.kind,'bootstrap');record.user.id='51';order.push('commit');return {credentialVersion:'version'};}},
    rememberVerifiedCredential:(user:any,version:string)=>{assert.equal(user.id,'51');assert.equal(version,'version');order.push('version');},
    setAuthUserRecord:()=>{order.push('cache');},resolveDeviceIdFromRequest:()=> 'phone',issueDeviceScopedAuthToken:async()=>{order.push('session');return 'fixture-token';}},async post=>{
      const response=await post('/api/auth/access-request',{...signup,role:'admin'},{'x-initial-admin-token':process.env.INITIAL_ADMIN_SETUP_TOKEN!});assert.equal(response.status,201);
    });assert.deepEqual(order,['commit','version','cache','session']);
  }finally{if(before===undefined)delete process.env.INITIAL_ADMIN_SETUP_TOKEN;else process.env.INITIAL_ADMIN_SETUP_TOKEN=before;}
});

test('admin creation rejects string-valued native privilege flags before any account write',async()=>{
  let writes=0;
  await authHttp({authRegistration:{create:async()=>{writes++;}}},async post=>{
    for(const flag of ['false','true',1])assert.equal((await post('/api/admin/create-admin',{...signup,systemAdministrator:flag})).status,400);
  });assert.equal(writes,0);
});
