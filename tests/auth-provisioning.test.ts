import assert from 'node:assert/strict';
import test from 'node:test';
import {once} from 'node:events';
import express from 'express';
import {readAuthIdentity,assertCredentialEmailOwner} from '../server/services/auth-identity';
import {createCurrentAccountAuth,getVerifiedRequestUser,canReceiveWorkspaceUpdates} from '../server/services/current-account-auth';
import {authRuntime} from './helpers/auth-runtime';
import {registerAuthRoutes} from '../server/routes/auth.routes';

test('login identifiers stay whole; duplicate email/login candidates and shared email credentials fail closed',async()=>{
  const cached={user:{id:'51',login:'worker',email:'worker@real.test'}};
  const runtime=authRuntime(['getAuthUserByIdentifier'],{authUsersByEmail:new Map([['worker@real.test',cached]]),authUsersByLogin:new Map([['worker',cached]])});
  assert.equal(runtime.getAuthUserByIdentifier('worker@unrelated.test'),null);
  assert.equal(runtime.getAuthUserByIdentifier('worker'),cached);
  let rows:any[]=[{rowid:51,email:'same@test',login:'one'},{rowid:52,email:'same@test',login:'two'}];
  const db={query:async(_sql:string,params:string[])=>{assert.equal(params[0],'same@test');return [rows];}} as any;
  await assert.rejects(readAuthIdentity(db,{identifier:' SAME@test '}),/Multiple accounts/);
  await assert.rejects(assertCredentialEmailOwner(db,'51','same@test'),/ownership/);
  rows=[rows[0]];assert.equal((await readAuthIdentity(db,{identifier:'same@test'})).rowid,51);
  await assertCredentialEmailOwner(db,'51','same@test');
});

test('subject profile loads by ID despite changed/shared email; outage never substitutes the cached account',async()=>{
  let offline=false;const seen:any[]=[];
  const db={query:async(sql:string,params:any[])=>{seen.push(params);assert.match(sql,/u.rowid=\?/);if(offline)throw Error('offline');return [[{rowid:51,login:'owner',email:'changed@test',statut:1}]];}} as any;
  const runtime=authRuntime(['getAuthRecordForSubject','buildAuthRecordFromMySqlRow'],{
    getMySqlPool:async()=>db,getLatestAccessRequestByEmailFromMySql:async()=>null,hydrateAuthRecordWithAccessRequest:async(r:any)=>r,
    authUsersByEmail:new Map([['changed@test',{user:{id:'52'}}]]),authUsersByLogin:new Map(),
    ensureAccessRequestAssignmentColumns:async()=>{},ensureUserWorkspaceAccessTable:async()=>{},
    ensureCompaniesTableInMySql:async()=>{},
    withAuthProfileSnapshot:async(_pool:any,work:any)=>work(),authProfileConnection:{getStore:()=>db},
  });
  const record=await runtime.getAuthRecordForSubject('dolibarr_51');assert.equal(record.user.id,'51');assert.equal(record.user.email,'changed@test');
  assert.equal(record.user.companyId,'');assert.equal(record.passwordHash,'');assert.deepEqual(seen,[['51']]);
  offline=true;await assert.rejects(runtime.getAuthRecordForSubject('51'),/offline/);
});

test('username-only canonical accounts retain synthetic credential identity without trusting an email prefix',async()=>{
  const db={query:async(sql:string)=>sql.includes('LOWER(TRIM(email))') ? [[]] : [[{rowid:51,email:null,login:'worker'}]]} as any;
  await assertCredentialEmailOwner(db,'51','worker@dolibarr.local');
  await assert.rejects(assertCredentialEmailOwner(db,'51','other@dolibarr.local'),/ownership/);
  await assert.rejects(assertCredentialEmailOwner(db,'51','worker@unrelated.test'),/ownership/);
});

test('approved app-only and request-only session subjects retain their own profile before canonical provisioning',async()=>{
  const apps=[{id:'app-only',email:'app@test',name:'App',role:'manager'}];
  const requests=[{id:'request-only',email:'request@test',name:'Request',approved_role:'hr'}];
  const db={query:async(sql:string,params:string[])=>{
    if(sql.includes('nmy5_user')||sql.includes('lff_identity_resolutions'))return [[]];
    const rows=sql.includes('lff_users')?apps:requests;
    return [rows.filter(row=>sql.includes('LOWER(TRIM(email))')?row.email===params[0]:params.includes(row.id))];
  }} as any;
  const app=await readAuthIdentity(db,{subject:'app-only'}),request=await readAuthIdentity(db,{subject:'access_request-only'});
  assert.equal(app.rowid,'app-only');assert.equal(app.job,'manager');
  assert.equal(request.rowid,'access_request-only');assert.equal(request.job,'hr');
});

test('login and token endpoints return a retryable error when preflight storage is unavailable, without issuing a token',async()=>{
  const app=express();app.use(express.json());let issues=0;
  registerAuthRoutes(app,{requireAuth:(_req:any,_res:any,next:any)=>next(),requireRoles:()=> (_req:any,_res:any,next:any)=>next(),
    initAuthUsersStore:async()=>{throw Error('fixture database offline');},issueDeviceScopedAuthToken:async()=>{issues++;}});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert(address&&typeof address!=='string');
  try {for(const path of ['login','token']) {
    const response: Awaited<ReturnType<typeof fetch>>=await fetch(`http://127.0.0.1:${address.port}/api/auth/${path}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({identifier:'fixture@test',password:'fixture'})});
    assert.equal(response.status,503);assert.equal((await response.json()).code,'AUTH_UNAVAILABLE');
  }assert.equal(issues,0);}finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});

test('password success returns fresh saved role/access and rejects deactivation or a deleted DB account without cache fallback',async()=>{
  let found=true,current:any={user:{id:'51',role:'employee',companyIds:[],approvalStatus:'approved'}};
  const runtime=authRuntime(['authenticateCredentials'],{initAuthUsersStore:async()=>{},syncAuthUserCacheForEmail:async()=>found?{user:{id:'51',email:'owner@test'},passwordHash:'old'}:null,
    getAuthUserByIdentifier:()=>{throw Error('must not read stale cache');},getMySqlPool:async()=>({}),assertCredentialEmailOwner:async()=>{},
    ensureSecureCredentialsTable:async()=>{},verifyAccountPassword:async()=> 'version',authenticatedCredentialVersions:new WeakMap(),readSecurePasswordHash:async()=> 'secure',matchesStoredPasswordHash:()=>true,resolveApprovalStatus:(r:any)=>r.user.approvalStatus||'approved',getAuthRecordForSubject:async()=>current});
  const user=await runtime.authenticateCredentials('owner@test','password');assert.equal(user.role,'employee');assert.equal(user.companyIds.length,0);
  current=null;assert.equal(await runtime.authenticateCredentials('owner@test','password'),null);
  found=false;assert.equal(await runtime.authenticateCredentials('owner@test','password'),null);
});

test('only verified request aliases can hydrate workspaces; explicit empty and removed access cannot fall back to stale assignments',async()=>{
  let aliases=['51','dolibarr_51'],saved:any=null;
  const runtime=authRuntime(['mergeApprovedAccessRequestIntoUser','hydrateAuthRecordWithAccessRequest'],{
    getMySqlPool:async()=>({}),recoverAccountIdentity:async()=>({canonicalId:'51',aliases}),resolveApprovalStatus:()=> 'approved',
    getUserWorkspaceAccess:async()=>saved,getCompanyProfilesByIds:async(ids:string[])=>new Map(ids.filter(id=>id!=='removed').map(id=>[id,{id,name:id}])),
  });
  const record={user:{id:'51',role:'employee',companyIds:[],companyId:'',approvalStatus:'approved'}};
  const request={id:'other',status:'approved',assignedCompanyIds:['private'],requestedRole:'employee'};
  assert.equal((await runtime.hydrateAuthRecordWithAccessRequest(record,request)).user.companyId,'');
  aliases.push('access_other');assert.equal((await runtime.hydrateAuthRecordWithAccessRequest(record,request)).user.companyId,'private');
  for(const companyIds of [[],['removed']]) {
    saved={companyIds};const result=await runtime.hydrateAuthRecordWithAccessRequest(record,request);
    assert.equal(result.user.companyId,'');assert.equal(result.user.companyIds.length,0);
  }
  saved={companyIds:['own','second']};assert.deepEqual(Array.from((await runtime.hydrateAuthRecordWithAccessRequest(record,request)).user.companyIds),['own','second']);
});

test('fresh HTTP profile overrides stale admin claims, scopes each request, and fails closed during profile outage',async()=>{
  let role='employee',company='own',offline=false,enabled=true,loads=0;
  const app=express();
  app.use(createCurrentAccountAuth((req:any,_res:any,next:any)=>{req.auth={sub:'51',role:'admin'};next();},async()=>{
    loads++;if(offline)throw Error('offline');return enabled?{user:{id:'51',role,companyId:company,companyIds:[company],approvalStatus:'approved'} as any}:null;
  }));
  app.get('/admin',(req:any,res)=>res.status(req.auth.role==='admin'?200:403).json({}));
  app.get('/workspace/:id',(req,res)=>res.status(getVerifiedRequestUser(req)?.companyIds?.includes(String(req.params.id))?200:403).json({}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert(address&&typeof address!=='string');
  const get=(path:string)=>fetch(`http://127.0.0.1:${address.port}${path}`);
  try {
    assert.equal((await get('/admin')).status,403);role='admin';assert.equal((await get('/admin')).status,200);
    assert.equal((await get('/workspace/own')).status,200);company='new';assert.equal((await get('/workspace/own')).status,403);
    assert.equal((await get('/workspace/new')).status,200);offline=true;assert.equal((await get('/admin')).status,503);
    offline=false;enabled=false;assert.equal((await get('/admin')).status,401);assert.equal(loads,7);
  }finally {server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});

test('historical employee token can submit its verified canonical attendance owner, never another account',()=>{
  const runtime=authRuntime(['ensureUserMatch'],{getVerifiedRequestUser:()=>({id:'51'})});
  const request={auth:{sub:'old-app',role:'employee'}};
  assert.equal(runtime.ensureUserMatch(request,'51'),true);
  assert.equal(runtime.ensureUserMatch(request,'dolibarr_51'),true);
  assert.equal(runtime.ensureUserMatch(request,'old-app'),true);
  assert.equal(runtime.ensureUserMatch(request,'52'),false);
});

test('realtime delivery requires current supervisor role and retained workspace; HR/manager survive profile hydration',()=>{
  const runtime=authRuntime(['buildAuthRecordFromMySqlRow']);
  for(const role of ['hr','manager']) {
    const user=runtime.buildAuthRecordFromMySqlRow({rowid:51,login:'owner',statut:1,job:role,employee_category:'fixed_location'}).user;
    assert.equal(user.role,role);user.companyId='own';user.companyIds=['own','second'];
    assert.equal(canReceiveWorkspaceUpdates(user,'second'),true);
    assert.equal(canReceiveWorkspaceUpdates(user,'foreign'),false);
    user.role='employee';assert.equal(canReceiveWorkspaceUpdates(user,'own'),false);
  }
});

test('credential lookup outage cannot fall back to stale memory or a legacy password',async()=>{
  const runtime=authRuntime(['readSecurePasswordHash'],{ensureSecureCredentialsTable:async()=>{},getMySqlPool:async()=>({execute:async()=>{throw Error('offline');}}),
    securePasswordHashesInMemory:new Map([['owner@test','old-hash']]),isSecurePasswordHash:()=>true});
  await assert.rejects(runtime.readSecurePasswordHash('owner@test'),/offline/);
});

test('privilege grant locks the exact active admin, propagates failures, and cannot reactivate a demoted/deleted owner',async()=>{
  let row:any={rowid:51,email:'owner@test',admin:1,statut:1,entity:1},writes=0,commits=0,rollbacks=0,fail=false;
  const connection={beginTransaction:async()=>{},query:async(sql:string,params:any[])=>{assert.match(sql,/WHERE rowid=\? FOR UPDATE/);assert.deepEqual(Array.from(params),['51']);return [row?[row]:[]];},
    execute:async(sql:string)=>{assert.match(sql,/INSERT IGNORE INTO nmy5_user_rights/);if(fail)throw Error('grant failed');writes++;},commit:async()=>{commits++;},rollback:async()=>{rollbacks++;},release:()=>{}};
  const runtime=authRuntime(['forceDolibarrAdminPrivilegesForUserIdentity','grantDolibarrAllPermissions'],{getMySqlPool:async()=>({getConnection:async()=>connection})});
  const user={id:'51',email:'owner@test'};await runtime.forceDolibarrAdminPrivilegesForUserIdentity(user);assert.equal(writes,1);assert.equal(commits,1);
  row.admin=0;await assert.rejects(runtime.forceDolibarrAdminPrivilegesForUserIdentity(user),/changed/);
  row={...row,admin:1,statut:0};await assert.rejects(runtime.forceDolibarrAdminPrivilegesForUserIdentity(user),/changed/);
  row={...row,statut:1};fail=true;await assert.rejects(runtime.forceDolibarrAdminPrivilegesForUserIdentity(user),/grant failed/);
  row=null;await assert.rejects(runtime.forceDolibarrAdminPrivilegesForUserIdentity(user),/changed/);assert.equal(writes,1);assert.equal(rollbacks,4);
});

test('provisioned app roles survive fresh DB hydration without granting Dolibarr system-admin rights',()=>{
  const runtime=authRuntime(['buildAuthRecordFromMySqlRow']);
  for(const role of ['admin','employee','salesperson','hr','manager']) {
    const record=runtime.buildAuthRecordFromMySqlRow({rowid:51,login:'fixture',admin:0,statut:1,job:role,employee_category:'fixed_location'});
    assert.equal(record.user.role,role);
  }
});
