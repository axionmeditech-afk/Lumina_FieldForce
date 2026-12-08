import assert from 'node:assert/strict';
import {randomBytes,randomUUID,scryptSync,timingSafeEqual,createHash,createHmac} from 'node:crypto';
import type {Pool} from 'mysql2/promise';
import {authRuntime} from '../tests/helpers/auth-runtime';
import {readAccessReviewScope} from '../server/services/access-review-scope';
import {createAuthRegistration,authorizeAuthReviewer,ensureAuthFlowTables} from '../server/services/auth-registration';
import {ensureAccountCredentialTables,verifyAccountPassword,assertCredentialVersion} from '../server/services/account-credentials';
import {previewCredentialRecovery,commitCredentialRecovery} from '../server/services/credential-recovery';
import {selectAccountIdentity} from '../server/services/account-identity';
import {ensureAccountPolicyTables,migrateAccountPolicies} from '../server/services/account-policy-migration';

export async function runCredentialFlowChecks(db:Pool,check:(name:string,work:()=>Promise<void>)=>Promise<void>) {
  const add=async(table:string,column:string,type:string)=>{
    const [rows]=await db.query<any[]>('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',[table,column]);
    if(!rows.length)await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  for(const column of ['name','requested_role','approved_role','requested_department','requested_branch','requested_company_name','reviewed_by_id','reviewed_by_name','review_comment','assigned_manager_id','assigned_manager_name'])await add('lff_access_requests',column,'VARCHAR(255) NULL');
  await add('lff_access_requests','assigned_company_ids_json','LONGTEXT NULL');await add('lff_access_requests','reviewed_at','DATETIME NULL');
  await add('nmy5_user','pass','VARCHAR(255) NULL');await add('lff_geofences','company_id','VARCHAR(64) NULL');
  await db.query('CREATE TABLE IF NOT EXISTS lff_auth_credentials(email VARCHAR(255) PRIMARY KEY,password_hash VARCHAR(512)) ENGINE=InnoDB');
  await ensureAccountPolicyTables(db);await ensureAuthFlowTables(db);await ensureAccountCredentialTables(db);
  await db.query("INSERT INTO lff_companies(id,name,legal_name,primary_branch,created_at,updated_at) VALUES ('credential-office','Credential Office','Credential Office','Main',NOW(),NOW())");
  await db.query("INSERT INTO lff_geofences(id,company_id,assigned_employee_ids_json) VALUES ('credential-zone','credential-office','[]')");
  await db.query("INSERT INTO nmy5_user(rowid,email,login,admin,statut,job,datec,entity) VALUES (9901,'credential-admin@example.test','credential-admin',1,1,'admin',NOW(),1),(9902,'credential-manager@example.test','credential-manager',0,1,'manager',NOW(),1)");
  await db.query("INSERT INTO lff_user_workspace_access(user_id,company_ids_json) VALUES ('9902','[\"credential-office\"]')");
  let failOn='';
  const pool=new Proxy(db,{get(target,key){if(key==='getConnection')return async()=>{
    const conn=await target.getConnection();return new Proxy(conn,{get(c,k){if(k==='execute')return async(sql:string,...args:any[])=>{
      if(failOn&&sql.includes(failOn))throw Error('injected transaction failure');return (c.execute as any)(sql,...args);
    };const v=(c as any)[k];return typeof v==='function'?v.bind(c):v;}});
  };const v=(target as any)[key];return typeof v==='function'?v.bind(target):v;}});
  const runtime=authRuntime(['upsertAuthUserInMySqlUnlocked','insertAccessRequestInMySql','getAccessRequestByIdFromMySql',
    'buildAuthRecordFromMySqlRow','listAccessRequestsFromMySql','isLikelyMd5','buildLoginFromEmailAndName','hashPassword','hashLegacyDolibarrPassword','hashPasswordLegacy','matchesStoredPasswordHash','safeStringEqual',
    'forceDolibarrAdminPrivilegesForUserIdentity','grantDolibarrAllPermissions'],{
    getMySqlPool:async()=>pool,ensureAccessRequestAssignmentColumns:async()=>{},resolveApprovalStatus:(record:any)=>record.approvalStatus,
    selectAccountIdentity,migrateAccountPolicies,randomBytes,scryptSync,timingSafeEqual,createHash,Buffer,
    SCRYPT_N:1<<15,SCRYPT_R:8,SCRYPT_P:1,SCRYPT_KEY_LENGTH:64,
  });
  const hash=runtime.hashPassword,verify=runtime.matchesStoredPasswordHash;
  const secret=hash('FixturePassword12!'),other=hash('OtherPassword12!');
  const flow=createAuthRegistration({pool:async()=>pool,prepare:async()=>{},upsert:runtime.upsertAuthUserInMySqlUnlocked,
    writeRequest:runtime.insertAccessRequestInMySql,readRequest:runtime.getAccessRequestByIdFromMySql,listRequests:runtime.listAccessRequestsFromMySql,
    verifyPassword:verify,buildUser:(input:any)=>({...input,id:'fixture-generated'}),grant:runtime.forceDolibarrAdminPrivilegesForUserIdentity,
    authorize:(conn,actor,companies,system)=>authorizeAuthReviewer(conn,actor,companies,system,['credential-admin@example.test']),
  });
  let serial=0;
  const draft=(kind='pending')=>{const n=++serial,email=`credential-${n}@example.test`,id=randomUUID();return {
    record:{user:{id:'fixture-'+id,email,name:'Credential Fixture',login:'credential-'+n,role:kind==='pending'?'employee':'admin',companyId:'',companyIds:[] as string[]},passwordHash:secret,approvalStatus:kind==='pending'?'pending':'approved'},
    request:{id,email,name:'Credential Fixture',requestedRole:'employee',requestedCompanyName:'Credential Office',requestedAt:new Date().toISOString(),status:'pending',passwordHash:secret,assignedCompanyIds:[]},
  };};
  const pending=async()=>{const d=draft();await flow.create(d.record,'Credential Office',{kind:'pending',request:d.request});return d;};
  const approved={action:'approved',role:'employee',companyIds:['credential-office']};
  const readAccount=async(id:string)=>{const [rows]=await db.query<any[]>('SELECT * FROM nmy5_user WHERE rowid=?',[id]);return rows[0];};
  const digest=(value:string)=>createHmac('sha256','disposable-integration-only').update(value).digest('hex');
  const recovery=async(id:string,password='RecoveredPassword12!')=>{const view=await previewCredentialRecovery(db,id);return {requestId:randomUUID(),userId:id,generation:view.generation,expectedVersion:view.version,password,reason:'Disposable fixture ownership verified',confirmed:true as const};};
  const commit=async(input:any)=>{const conn=await pool.getConnection();
    const name='attendance:'+createHash('sha256').update(input.userId).digest('hex').slice(0,48);
    try{await conn.query('SELECT GET_LOCK(?,5)',[name]);return await commitCredentialRecovery(conn,'9901',input,hash,digest,['credential-admin@example.test']);}
    finally{await conn.query('SELECT RELEASE_LOCK(?)',[name]);conn.release();}
  };

  await check('pending signup account, credential, binding and request roll back together at every mandatory write',async()=>{
    for(const point of ['INSERT INTO lff_account_credentials','INSERT INTO lff_auth_request_accounts','INSERT INTO lff_auth_flow_audit']) {
      const d=draft(),original=d.record.user.id;failOn=point;
      await assert.rejects(flow.create(d.record,'Credential Office',{kind:'pending',request:d.request}),/injected/);failOn='';
      assert.equal(d.record.user.id,original);
      const [accounts]=await db.query<any[]>('SELECT rowid FROM nmy5_user WHERE email=?',[d.request.email]);assert.equal(accounts.length,0);
      assert.equal(await runtime.getAccessRequestByIdFromMySql(d.request.id),null);
    }
  });
  let first:any;
  await check('concurrent signup retries create one disabled account and retain the first committed credential',async()=>{
    const d=draft(),second=structuredClone(d);second.request.id=randomUUID();second.record.passwordHash=other;second.request.passwordHash=other;
    const results=await Promise.all([flow.create(d.record,'Credential Office',{kind:'pending',request:d.request}),flow.create(second.record,'Credential Office',{kind:'pending',request:second.request})]);
    assert.equal(results.filter(r=>r.alreadyPending).length,1);
    first=results[0].alreadyPending?second:d;
    assert.equal(Number((await readAccount(first.record.user.id)).statut),0);
    assert.equal(await verifyAccountPassword(db,first.record.user.id,'FixturePassword12!',verify,hash),null);
    const [rows]=await db.query<any[]>('SELECT COUNT(*) n FROM lff_account_credentials WHERE user_id=?',[first.record.user.id]);assert.equal(rows[0].n,1);
  });
  await check('approval geofence failure rolls back status, workspace, role and request; retry commits them together',async()=>{
    const d=await pending();failOn='UPDATE lff_geofences';
    await assert.rejects(flow.review('9901',d.request.id,approved),/injected/);failOn='';
    assert.equal((await readAccount(d.record.user.id)).statut,0);assert.equal((await runtime.getAccessRequestByIdFromMySql(d.request.id)).status,'pending');
    const [access]=await db.query<any[]>('SELECT * FROM lff_user_workspace_access WHERE user_id=?',[d.record.user.id]);assert.equal(access.length,0);
    await flow.review('9901',d.request.id,approved);
    assert.equal((await readAccount(d.record.user.id)).statut,1);
    const [zones]=await db.query<any[]>("SELECT assigned_employee_ids_json FROM lff_geofences WHERE id='credential-zone'");assert(JSON.parse(zones[0].assigned_employee_ids_json).includes(d.record.user.id));
    assert.equal((await flow.review('9901',d.request.id,approved)).replayed,true);
    await assert.rejects(flow.review('9901',d.request.id,{...approved,role:'manager'}),/decision already/);
  });
  await check('concurrent approval/rejection has one winner and cannot reactivate or overwrite an already reviewed request',async()=>{
    const d=await pending();const results=await Promise.allSettled([flow.review('9901',d.request.id,approved),flow.review('9901',d.request.id,{action:'rejected'})]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    const request=await runtime.getAccessRequestByIdFromMySql(d.request.id);
    assert.equal((await readAccount(d.record.user.id)).statut,request.status==='approved'?1:0);
  });
  await check('review rejects invented/foreign workspace and stale reviewer role without partial activation',async()=>{
    const d=await pending();await assert.rejects(flow.review('9901',d.request.id,{...approved,companyIds:['invented']}),/existing workspace/);
    await assert.rejects(flow.review('9902',d.request.id,{...approved,companyIds:['foreign']}),/workspaces/);
    await db.query("UPDATE nmy5_user SET job='employee' WHERE rowid=9902");
    await assert.rejects(flow.review('9902',d.request.id,approved),/review access/);
    assert.equal((await readAccount(d.record.user.id)).statut,0);
  });
  await check('historical pending requests require matching owned credential and reject ambiguous owners',async()=>{
    const d=await pending();await db.query('DELETE FROM lff_auth_request_accounts WHERE request_id=?',[d.request.id]);
    await db.query('UPDATE lff_access_requests SET password_hash=? WHERE id=?',[other,d.request.id]);
    await assert.rejects(flow.review('9901',d.request.id,approved),/does not own/);
    assert.equal((await readAccount(d.record.user.id)).statut,0);
    await db.query('UPDATE lff_access_requests SET password_hash=? WHERE id=?',[secret,d.request.id]);
    await flow.review('9901',d.request.id,approved);
    const a=await pending(),b=await pending();
    await db.query('DELETE FROM lff_auth_request_accounts WHERE request_id=?',[a.request.id]);
    await db.query('UPDATE nmy5_user SET email=? WHERE rowid=?',[a.record.user.email,b.record.user.id]);
    await assert.rejects(flow.review('9901',a.request.id,approved),/ambiguous/);
    assert.equal((await readAccount(a.record.user.id)).statut,0);
  });
  await check('rejected signup can resubmit with verified existing password without overwriting its credential or identity',async()=>{
    const d=await pending();await flow.review('9901',d.request.id,{action:'rejected'});
    const before=await previewCredentialRecovery(db,'9901');assert(before.userId==='9901');
    const resubmit=structuredClone(d);resubmit.request.id=randomUUID();resubmit.record.user.id='retry-temporary';resubmit.record.passwordHash=other;
    await assert.rejects(flow.create(resubmit.record,'Credential Office',{kind:'pending',request:resubmit.request,password:'WrongPassword12!'}),/existing password/);
    assert.equal(await runtime.getAccessRequestByIdFromMySql(resubmit.request.id),null);
    const saved=await flow.create(resubmit.record,'Credential Office',{kind:'pending',request:resubmit.request,password:'FixturePassword12!'});
    assert.equal(saved.user?.id,d.record.user.id);assert.equal((await readAccount(d.record.user.id)).statut,0);
    const [owned]=await db.query<any[]>('SELECT password_hash FROM lff_account_credentials WHERE user_id=?',[d.record.user.id]);assert.equal(owned[0].password_hash,secret);
    await flow.review('9901',resubmit.request.id,approved);
    assert(await verifyAccountPassword(db,d.record.user.id,'FixturePassword12!',verify,hash));
    assert.equal(await verifyAccountPassword(db,d.record.user.id,'OtherPassword12!',verify,hash),null);
  });
  await check('bootstrap rights failure rolls back account/password; simultaneous different-email bootstraps have one winner',async()=>{
    const [prior]=await db.query<any[]>('SELECT rowid,statut FROM nmy5_user');await db.query('UPDATE nmy5_user SET statut=0');
    try {
      const d=draft('bootstrap');failOn='INSERT IGNORE INTO nmy5_user_rights';await assert.rejects(flow.create(d.record,'Credential Office',{kind:'bootstrap'}),/injected/);failOn='';
      const [absent]=await db.query<any[]>('SELECT rowid FROM nmy5_user WHERE email=?',[d.record.user.email]);assert.equal(absent.length,0);
      const a=draft('bootstrap'),b=draft('bootstrap');
      const result=await Promise.allSettled([flow.create(a.record,'Credential Office',{kind:'bootstrap'}),flow.create(b.record,'Credential Office',{kind:'bootstrap'})]);
      assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
      const winner=result[0].status==='fulfilled'?a:b;await db.query('UPDATE nmy5_user SET statut=0 WHERE rowid=?',[winner.record.user.id]);
    }finally {failOn='';for(const row of prior)await db.query('UPDATE nmy5_user SET statut=? WHERE rowid=?',[row.statut,row.rowid]);}
  });
  await check('request list and review share authoritative source scope, reject request stealing and respect workspace revocation',async()=>{
    await db.query("UPDATE nmy5_user SET job='manager',statut=1 WHERE rowid=9902");
    await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES ('9901-unprovisioned','unprovisioned-reviewer@example.test','approved')");
    const connection=await db.getConnection();
    try {
      await assert.rejects(authorizeAuthReviewer(connection,'9901-unprovisioned',[],false),/Provision/);
      await assert.rejects(readAccessReviewScope(connection,'9901-unprovisioned'),/Provision/);
    }finally{connection.release();}
    const own=await pending(),foreign=await pending();
    await db.query("UPDATE lff_access_requests SET requested_company_name='Unassigned foreign office' WHERE id=?",[foreign.request.id]);
    const scoped=await flow.list('9902','pending');assert(scoped.some(r=>r.id===own.request.id));assert(!scoped.some(r=>r.id===foreign.request.id));
    await assert.rejects(flow.review('9902',foreign.request.id,approved),/outside your assigned/);
    assert.equal((await readAccount(foreign.record.user.id)).statut,0);
    await flow.review('9902',own.request.id,{action:'rejected'});
    assert.equal((await runtime.getAccessRequestByIdFromMySql(own.request.id)).status,'rejected');
    await db.query("UPDATE lff_user_workspace_access SET company_ids_json='[]' WHERE user_id='9902'");
    assert.equal((await flow.list('9902','pending')).length,0);
    assert((await flow.list('9901','pending')).some(r=>r.id===foreign.request.id));
  });
  await check('app-admin creation retains its role after DB reload without granting system privileges',async()=>{
    const d=draft('admin');await flow.create(d.record,'Credential Office',{kind:'admin',actorId:'9901',systemAdministrator:false});
    const row=await readAccount(d.record.user.id);assert.equal(row.admin,0);assert.equal(row.job,'admin');assert.equal(row.statut,1);
    assert.equal(runtime.buildAuthRecordFromMySqlRow(row).user.role,'admin');
    const [access]=await db.query<any[]>('SELECT company_ids_json FROM lff_user_workspace_access WHERE user_id=?',[d.record.user.id]);
    assert.deepEqual(JSON.parse(access[0].company_ids_json),['credential-office']);assert.deepEqual(d.record.user.companyIds,['credential-office']);
    const unassigned=draft('admin');await flow.create(unassigned.record,'Workspace not created',{kind:'admin',actorId:'9901',systemAdministrator:false});
    assert.equal(unassigned.record.user.companyId,'');assert.deepEqual(unassigned.record.user.companyIds,[]);
    await db.query("INSERT INTO lff_companies(id,name,legal_name,created_at,updated_at) VALUES ('credential-second','Credential Second','Credential Second',NOW(),NOW())");
    for(const ids of [['credential-second','credential-office'],[]]) {
      const legacy=draft('admin'),oldId=legacy.record.user.id;
      await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES (?,?,'approved')",[oldId,legacy.record.user.email]);
      await db.query('INSERT INTO lff_user_workspace_access(user_id,company_ids_json,updated_by) VALUES (?,?,?)',[oldId,JSON.stringify(ids),'prior-reviewer']);
      await flow.create(legacy.record,'Credential Office',{kind:'admin',actorId:'9901',systemAdministrator:false});
      assert.deepEqual(legacy.record.user.companyIds,ids);
      const [retained]=await db.query<any[]>('SELECT company_ids_json,updated_by FROM lff_user_workspace_access WHERE user_id=?',[legacy.record.user.id]);
      assert.deepEqual(JSON.parse(retained[0].company_ids_json),ids);assert.equal(retained[0].updated_by,'prior-reviewer');
    }

    assert(await verifyAccountPassword(db,d.record.user.id,'FixturePassword12!',verify,hash));
    const privileged=draft('admin');await assert.rejects(flow.create(privileged.record,'Credential Office',{kind:'admin',actorId:d.record.user.id,systemAdministrator:true}),/system administrator/);
  });
  let owner:string,otherOwner:string;
  await check('shared email never adopts a common legacy secret; explicit recovery owns only the selected account',async()=>{
    const a=await pending(),b=await pending();await flow.review('9901',a.request.id,approved);await flow.review('9901',b.request.id,approved);
    owner=a.record.user.id;otherOwner=b.record.user.id;
    await db.query('DELETE FROM lff_account_credentials WHERE user_id IN (?,?)',[owner,otherOwner]);
    await db.query("UPDATE nmy5_user SET email='credential-shared@example.test' WHERE rowid IN (?,?)",[owner,otherOwner]);
    await db.query("INSERT INTO lff_auth_credentials(email,password_hash) VALUES ('credential-shared@example.test',?)",[secret]);
    await assert.rejects(verifyAccountPassword(db,owner,'FixturePassword12!',verify,hash),/ownership/);
    // Exact current subjects are isolated even though the old approved requests retain their old emails.
    const input=await recovery(owner);await commit(input);
    assert(await verifyAccountPassword(db,owner,input.password,verify,hash));
    await assert.rejects(verifyAccountPassword(db,otherOwner,input.password,verify,hash),/ownership/);
    assert.equal(await verifyAccountPassword(db,owner,'FixturePassword12!',verify,hash),null);
  });
  await check('password recovery rollback restores credential and session when audit insertion fails',async()=>{
    await db.query(`INSERT INTO lff_auth_sessions(user_id,device_id,token_hash,is_active) VALUES (?,'fixture-phone','fixture-token',1) ON DUPLICATE KEY UPDATE is_active=1`,[owner]);
    await db.query(`INSERT INTO lff_auth_sessions(user_id,device_id,token_hash,is_active) VALUES (?,'other-phone','other-token',1) ON DUPLICATE KEY UPDATE is_active=1`,[otherOwner]);
    const input=await recovery(owner,'SecondRecovered12!');failOn='INSERT INTO lff_credential_audit';await assert.rejects(commit(input),/injected/);failOn='';
    assert(await verifyAccountPassword(db,owner,'RecoveredPassword12!',verify,hash));
    const [rows]=await db.query<any[]>('SELECT is_active FROM lff_auth_sessions WHERE user_id=?',[owner]);assert.equal(rows[0].is_active,1);
    await commit(input);
    const [sessions]=await db.query<any[]>('SELECT user_id,is_active FROM lff_auth_sessions WHERE user_id IN (?,?)',[owner,otherOwner]);
    assert.equal(sessions.find(r=>r.user_id===owner).is_active,0);assert.equal(sessions.find(r=>r.user_id===otherOwner).is_active,1);
  });
  await check('concurrent credential recovery is version checked, retry safe and blocks stale-password token issuance',async()=>{
    const oldVersion=await verifyAccountPassword(db,owner,'SecondRecovered12!',verify,hash);assert(oldVersion);
    const a=await recovery(owner,'ThirdRecovered12!'),b={...a,requestId:randomUUID(),password:'FourthRecovered12!'};
    const result=await Promise.allSettled([commit(a),commit(b)]);assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
    const winner=result[0].status==='fulfilled'?a:b;
    assert.equal((await commit(winner)).replayed,true);
    await assert.rejects(commit({...winner,password:'ChangedPayload12!'}),/different details/);
    await assert.rejects(assertCredentialVersion(db as any,owner,oldVersion),/credentials changed/);
    const version=await verifyAccountPassword(db,owner,winner.password,verify,hash);assert(version);await assertCredentialVersion(db as any,owner,version);
    const latest=await recovery(owner,'LatestPassword12!');await commit(latest);
    await db.query('UPDATE lff_auth_sessions SET is_active=1 WHERE user_id=?',[owner]);
    assert.equal((await commit(winner)).superseded,true);
    const [active]=await db.query<any[]>('SELECT is_active FROM lff_auth_sessions WHERE user_id=?',[owner]);assert.equal(active[0].is_active,1);
  });
  await check('unique legacy migration prefers secure store and never falls back to an obsolete native password',async()=>{
    const d=await pending();await flow.review('9901',d.request.id,approved);const id=d.record.user.id;
    await db.query('DELETE FROM lff_account_credentials WHERE user_id=?',[id]);
    await db.query('UPDATE nmy5_user SET pass_crypted=? WHERE rowid=?',[runtime.hashLegacyDolibarrPassword('OldPassword12!'),id]);
    await db.query('INSERT INTO lff_auth_credentials(email,password_hash) VALUES (?,?)',[d.record.user.email,secret]);
    assert.equal(await verifyAccountPassword(db,id,'OldPassword12!',verify,hash),null);
    assert(await verifyAccountPassword(db,id,'FixturePassword12!',verify,hash));
    await db.query('UPDATE lff_auth_credentials SET password_hash=? WHERE email=?',[other,d.record.user.email]);
    assert.equal(await verifyAccountPassword(db,id,'OtherPassword12!',verify,hash),null);
  });
  await check('reused account generation and stale recovery preview fail closed without replacing credentials',async()=>{
    const view=await previewCredentialRecovery(db,owner),input=await recovery(owner);
    await db.query('UPDATE nmy5_user SET datec=DATE_ADD(datec,INTERVAL 1 DAY) WHERE rowid=?',[owner]);
    await assert.rejects(commit(input),/details changed/);
    await assert.rejects(verifyAccountPassword(db,owner,'AnyPassword12!',verify,hash,view.generation),/generation changed/);
    await assert.rejects(verifyAccountPassword(db,owner,'AnyPassword12!',verify,hash),/ownership needs/);
  });
}
