import assert from 'node:assert/strict';
import type {Pool} from 'mysql2/promise';
import {authorizedSupervisorRegistrations} from '../server/services/supervisor-push-scope';
import type {PushRegistration} from '../server/services/push-receipts';

/** Disposable local schema only; no requests to a push provider. */
export async function runSupervisorPushChecks(db:Pool,check:(name:string,work:()=>Promise<void>)=>Promise<void>) {
  const office='credential-office';
  await db.query(`INSERT INTO nmy5_user(rowid,email,login,statut,admin,job,datec) VALUES
    (15001,'supervisor-shared@example.test','scope-manager',1,0,'manager',NOW()),
    (15002,'supervisor-shared@example.test','scope-worker',1,0,'employee',NOW()),
    (15003,'supervisor-disabled@example.test','scope-disabled',0,1,'admin',NOW()),
    (15004,'supervisor-foreign@example.test','scope-foreign',1,0,'hr',NOW()),
    (15005,'supervisor-empty@example.test','scope-empty',1,1,'admin',NOW())`);
  await db.query(`INSERT INTO lff_users(id,email,approval_status) VALUES ('scope-old','supervisor-shared@example.test','approved'),('scope-empty-old','supervisor-empty@example.test','approved')`);
  for(const [id,ids] of [['15001',[office]],['15002',[office]],['15003',[office]],['15004',['credential-second']],['15005',[]],['scope-empty-old',[office]]] as [string,string[]][]) {
    await db.query('INSERT INTO lff_user_workspace_access(user_id,company_ids_json) VALUES (?,?)',[id,JSON.stringify(ids)]);
  }
  const owners=['15001','15002','15003','15004','15005','scope-old'];
  for(const owner of owners)await db.query(`INSERT INTO lff_push_devices(push_token,user_id,company_id,device_id,platform,active,last_seen_at)
    VALUES (?,?,?,?,'android',1,NOW(3))`,['ExpoPushToken[scope_'+owner+']',owner,office,'device-'+owner]);
  const read=async()=>{const [rows]=await db.query<any[]>("SELECT push_token,user_id,device_id,last_seen_at FROM lff_push_devices WHERE push_token LIKE 'ExpoPushToken[scope_%'");return rows as PushRegistration[];};
  let expected=await read();
  await check('supervisor push isolates shared-email roles, revoked/empty/foreign access and ambiguous historical identity on mixed-collation MySQL',async()=>{
    // Identity and device tables deliberately have different default collations in this fixture.
    const allowed=await authorizedSupervisorRegistrations(db,office,expected);
    assert.deepEqual(allowed.map(r=>r.user_id),['15001']);
    assert.deepEqual(await authorizedSupervisorRegistrations(db,'missing-office',expected),[]);
  });
  await check('supervisor push ignores device owner/registration changes and rechecks deactivation and role/access revocation',async()=>{
    await db.query("UPDATE lff_push_devices SET user_id='15002' WHERE user_id='15001'");
    assert.deepEqual(await authorizedSupervisorRegistrations(db,office,expected),[]);
    await db.query("UPDATE lff_push_devices SET user_id='15001',last_seen_at=DATE_ADD(last_seen_at,INTERVAL 1 SECOND) WHERE push_token='ExpoPushToken[scope_15001]'");
    assert.deepEqual(await authorizedSupervisorRegistrations(db,office,expected),[]);
    expected=await read();assert.equal((await authorizedSupervisorRegistrations(db,office,expected)).length,1);
    await db.query("UPDATE nmy5_user SET job='employee' WHERE rowid=15001");assert.deepEqual(await authorizedSupervisorRegistrations(db,office,expected),[]);
    await db.query("UPDATE nmy5_user SET job='manager' WHERE rowid=15001");
    await db.query("UPDATE lff_user_workspace_access SET company_ids_json='[]' WHERE user_id='15001'");assert.deepEqual(await authorizedSupervisorRegistrations(db,office,expected),[]);
    await db.query('UPDATE lff_user_workspace_access SET company_ids_json=? WHERE user_id=?',[JSON.stringify([office]),'15001']);
    await db.query("INSERT INTO lff_account_controls(user_id,canonical_id,deactivated_at,actor_id) VALUES ('15001','15001',NOW(),'fixture')");
    assert.deepEqual(await authorizedSupervisorRegistrations(db,office,expected),[]);
  });
  await check('supervisor scope database failure propagates without an unscoped compatibility fallback',async()=>{
    const pool=new Proxy(db,{get(target,key){if(key==='getConnection')return async()=>{
      const conn=await target.getConnection();return new Proxy(conn,{get(c,k){if(k==='query')return async(sql:string,...args:any[])=>{
        if(sql.startsWith('SELECT id FROM lff_companies'))throw Error('fixture database outage');return (c.query as any)(sql,...args);
      };const v=(c as any)[k];return typeof v==='function'?v.bind(c):v;}});
    };const v=(target as any)[key];return typeof v==='function'?v.bind(target):v;}});
    await assert.rejects(authorizedSupervisorRegistrations(pool,office,expected),/outage/);
  });
}
