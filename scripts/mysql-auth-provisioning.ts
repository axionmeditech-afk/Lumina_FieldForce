import assert from 'node:assert/strict';
import type {Pool} from 'mysql2/promise';
import {authRuntime} from '../tests/helpers/auth-runtime';
import {readAuthIdentity,assertCredentialEmailOwner} from '../server/services/auth-identity';
import {ensureAccessRequestColumns} from '../server/services/access-request-schema';
import {authProfileConnection,withAuthProfileSnapshot} from '../server/services/auth-profile-snapshot';
import {getUserWorkspaceAccess,ensureUserWorkspaceAccessTable} from '../server/services/user-workspace-access';

export async function runAuthProvisioningChecks(db:Pool,check:(name:string,work:()=>Promise<void>)=>Promise<void>) {
  // Earlier integration fixtures intentionally contain only identity columns.
  // The production profile reader also orders by the request's creation time.
  await db.query('ALTER TABLE lff_access_requests ADD COLUMN requested_at DATETIME NULL');
  await check('access-request compatibility migration is idempotent on actual MySQL without changing approval data',async()=>{
    const [before]=await db.query<any[]>('SELECT id,email,status FROM lff_access_requests ORDER BY id');
    await Promise.all([ensureAccessRequestColumns(db),ensureAccessRequestColumns(db)]);
    const [after]=await db.query<any[]>('SELECT id,email,status FROM lff_access_requests ORDER BY id');assert.deepEqual(after,before);
  });
  await db.query('CREATE TABLE IF NOT EXISTS nmy5_hrm_employee_profile(fk_user INT PRIMARY KEY,employee_category VARCHAR(64)) ENGINE=InnoDB');
  await db.query("INSERT INTO nmy5_user(rowid,email,login,statut,admin,job,entity) VALUES (9811,'auth-shared@example.test','auth-owner-a',1,1,'Admin',1),(9812,'auth-shared@example.test','auth-owner-b',1,0,'Manager',1)");
  await db.query("INSERT INTO lff_companies(id,name,legal_name,created_at,updated_at) VALUES ('auth-office','Auth Office','Auth Office',NOW(),NOW()),('auth-second','Auth Second','Auth Second',NOW(),NOW())");
  await db.query("INSERT INTO lff_user_workspace_access(user_id,company_ids_json) VALUES ('9811','[\"auth-office\"]'),('9812','[\"auth-second\"]')");
  const names=['getAuthRecordForSubject','buildAuthRecordFromMySqlRow','hydrateAuthRecordWithAccessRequest',
    'mergeApprovedAccessRequestIntoUser','getLatestAccessRequestByEmailFromMySql','getCompanyProfilesByIds',
    'forceDolibarrAdminPrivilegesForUserIdentity','grantDolibarrAllPermissions'];
  let barrier:(()=>Promise<void>)|null=null;
  const pool=new Proxy(db,{get(target,key){if(key==='getConnection')return async()=>{
    const conn=await target.getConnection();return new Proxy(conn,{get(c,k){if(k==='query')return async(sql:string,...args:any[])=>{
      const result=await(c.query as any)(sql,...args);if(sql.startsWith('SELECT u.*')&&barrier)await barrier();return result;
    };const v=(c as any)[k];return typeof v==='function'?v.bind(c):v;}});
  };const v=(target as any)[key];return typeof v==='function'?v.bind(target):v;}});
  const runtime=authRuntime(names,{getMySqlPool:async()=>pool,authProfileConnection,withAuthProfileSnapshot,
    getUserWorkspaceAccess,ensureUserWorkspaceAccessTable,ensureCompaniesTableInMySql:async()=>{},
    ensureAccessRequestAssignmentColumns:()=>ensureAccessRequestColumns(db),resolveApprovalStatus:(r:any)=>r.user.approvalStatus});
  try {
    await check('subject-first profile keeps duplicate-email owners/workspaces separate; ambiguous credentials cannot mint a session',async()=>{
      await assert.rejects(readAuthIdentity(db,{identifier:'auth-shared@example.test'}),/Multiple accounts/);
      await assert.rejects(assertCredentialEmailOwner(db,'9811','auth-shared@example.test'),/ownership/);
      const a=await runtime.getAuthRecordForSubject('9811'),b=await runtime.getAuthRecordForSubject('dolibarr_9812');
      assert.equal(a.user.id,'9811');assert.equal(a.user.companyId,'auth-office');assert.equal(a.user.role,'admin');
      assert.equal(b.user.id,'9812');assert.equal(b.user.companyId,'auth-second');assert.equal(b.user.role,'manager');
      await db.query("UPDATE nmy5_user SET email='auth-other@example.test' WHERE rowid=9812");
      await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES ('9859','auth-other@example.test','approved')");
      assert.equal((await runtime.getAuthRecordForSubject('9859')).user.id,'9812','retired numeric subject must recover through approved evidence');
    });
    await check('concurrent role/workspace save cannot produce a mixed authorization snapshot; next request sees the committed change',async()=>{
      let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>{entered=r;}),hold=new Promise<void>(r=>{release=r;});
      barrier=async()=>{entered();await hold;};
      const pending=runtime.getAuthRecordForSubject('9811');await ready;
      const writer=await db.getConnection();
      try {await writer.beginTransaction();await writer.query("UPDATE nmy5_user SET admin=0,job='Manager' WHERE rowid=9811");
        await writer.query("UPDATE lff_user_workspace_access SET company_ids_json='[\"auth-second\"]' WHERE user_id='9811'");await writer.commit();
      }catch(error){await writer.rollback();throw error;}finally{writer.release();release();}
      const original=await pending;barrier=null;
      assert.equal(original.user.role,'admin');assert.equal(original.user.companyId,'auth-office');
      const fresh=await runtime.getAuthRecordForSubject('9811');assert.equal(fresh.user.role,'manager');assert.equal(fresh.user.companyId,'auth-second');
      await db.query("UPDATE lff_user_workspace_access SET company_ids_json='[]' WHERE user_id='9811'");
      const cleared=await runtime.getAuthRecordForSubject('9811');assert.equal(cleared.user.companyId,'');assert.equal(cleared.user.companyIds.length,0);
    });
    await check('privilege delivery writes only the exact active admin and cannot replay a grant after demotion or deactivation',async()=>{
      await db.query('CREATE TABLE IF NOT EXISTS nmy5_rights_def(id INT PRIMARY KEY,entity INT) ENGINE=InnoDB');
      await db.query('CREATE TABLE IF NOT EXISTS nmy5_user_rights(entity INT,fk_user INT,fk_id INT,UNIQUE KEY fixture_right(entity,fk_user,fk_id)) ENGINE=InnoDB');
      await db.query('INSERT INTO nmy5_rights_def(id,entity) VALUES (9811,1)');
      await db.query('UPDATE nmy5_user SET admin=1 WHERE rowid=9811');
      const user={id:'9811',email:'auth-shared@example.test'};
      await runtime.forceDolibarrAdminPrivilegesForUserIdentity(user);
      const [rights]=await db.query<any[]>('SELECT fk_user FROM nmy5_user_rights WHERE fk_id=9811');assert.deepEqual(rights.map(r=>r.fk_user),[9811]);
      await db.query('UPDATE nmy5_user SET admin=0 WHERE rowid=9811');await assert.rejects(runtime.forceDolibarrAdminPrivilegesForUserIdentity(user),/changed/);
      await db.query('UPDATE nmy5_user SET admin=1,statut=0 WHERE rowid=9811');await assert.rejects(runtime.forceDolibarrAdminPrivilegesForUserIdentity(user),/changed/);
      assert.equal(await runtime.getAuthRecordForSubject('9811'),null);
      const [rows]=await db.query<any[]>('SELECT statut,admin FROM nmy5_user WHERE rowid=9811');assert.equal(rows[0].statut,0);
    });
  }finally {
    await db.query("DELETE FROM lff_user_workspace_access WHERE user_id IN ('9811','9812')");
    await db.query('DELETE FROM nmy5_user WHERE rowid IN (9811,9812)');
    await db.query("DELETE FROM lff_users WHERE id='9859'");
    await db.query("DELETE FROM lff_companies WHERE id IN ('auth-office','auth-second')");
  }
}
