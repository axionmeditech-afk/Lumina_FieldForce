import assert from 'node:assert/strict';
import type {Pool} from 'mysql2/promise';
import {loadIdentityEvidence,recoverAccountIdentity} from '../server/services/identity-recovery';
import {assertAuthSubject} from '../server/services/auth-subject';
import {saveTrackingPolicy,isTrackingEnabled} from '../server/services/tracking-policy';

export async function runIdentityNamespaceChecks(db:Pool,check:(name:string,work:()=>Promise<void>)=>Promise<void>) {
  await db.query("INSERT INTO nmy5_user(rowid,email) VALUES (9151,'namespace-a@example.test'),(9152,'namespace-b@example.test')");
  try {
    await check('app/request namespace conflict blocks both historical owners and policy writes without changing saved policy',async()=>{
      await saveTrackingPolicy(db,'9151',false,'fixture');
      await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES ('access_namespace','namespace-b@example.test','approved')");
      await db.query("INSERT INTO lff_access_requests(id,email,status) VALUES ('namespace','namespace-a@example.test','approved')");
      const indexed=await loadIdentityEvidence(db);
      for(const id of ['9151','9152','access_namespace']) {
        await assert.rejects(recoverAccountIdentity(db,id),/conflict/i);
        assert.throws(()=>indexed(id),/conflict/i);
        await assert.rejects(saveTrackingPolicy(db,id,true,'fixture'),/conflict/i);
      }
      const [rows]=await db.query<any[]>("SELECT enabled FROM lff_tracking_policy WHERE user_id='9151'");assert.equal(rows[0].enabled,0);
      await db.query("DELETE FROM lff_access_requests WHERE id='namespace'");
      await db.query("DELETE FROM lff_users WHERE id='access_namespace'");
    });
    await check('numeric namespace conflicts fail closed in SQL and bulk recovery for both current accounts',async()=>{
      for(const alias of ['9151','dolibarr_9151']) {
        await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES (?,'namespace-b@example.test','approved')",[alias]);
        const indexed=await loadIdentityEvidence(db);
        for(const id of ['9151','9152',alias]) {
          await assert.rejects(recoverAccountIdentity(db,id),/conflict/i);assert.throws(()=>indexed(id),/conflict/i);
        }
        await db.query('DELETE FROM lff_users WHERE id=?',[alias]);
      }
    });
    await check('surviving approved app evidence restores request-prefixed identity and policy; profile proof rejects another account',async()=>{
      await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES ('access_namespace','namespace-a@example.test','approved')");
      const indexed=await loadIdentityEvidence(db);
      assert.equal(indexed('access_namespace').canonicalId,'9151');
      assert.equal((await recoverAccountIdentity(db,'access_namespace')).canonicalId,'9151');
      assert.equal(await isTrackingEnabled(db,'access_namespace'),false);
      await assertAuthSubject('access_namespace','9151',db);
      await assert.rejects(assertAuthSubject('access_namespace','9152',db),/no longer matches/);
      await saveTrackingPolicy(db,'access_namespace',true,'fixture');assert.equal(await isTrackingEnabled(db,'9151'),true);
    });
  } finally {
    await db.query("DELETE FROM lff_tracking_policy WHERE user_id IN ('9151','9152','access_namespace')");
    await db.query("DELETE FROM lff_users WHERE id IN ('9151','dolibarr_9151','access_namespace')");
    await db.query("DELETE FROM lff_access_requests WHERE id='namespace'");
    await db.query('DELETE FROM nmy5_user WHERE rowid IN (9151,9152)');
  }
}
