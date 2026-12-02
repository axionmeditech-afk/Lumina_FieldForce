import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import type { Pool } from 'mysql2/promise';
import { commitIdentityResolution, previewIdentityResolution, type IdentityResolutionInput } from '../server/services/identity-resolution';
import { recoverAccountIdentity, loadIdentityEvidence } from '../server/services/identity-recovery';
import { registerIdentityResolutionRoutes } from '../server/routes/identity-resolution.routes';
import { registerPushNotificationRoutes } from '../server/routes/push-notifications.routes';
import { registerPushDevice } from '../server/services/push-notifications';
import { recordPushTickets, pollPushReceipts, type PushRegistration } from '../server/services/push-receipts';

/** Called only by the generated, loopback Docker fixture. No provider requests. */
export async function runIdentityPushChecks(db: Pool, check: (name: string, work: () => Promise<void>) => Promise<void>) {
  await db.query("INSERT INTO nmy5_user(rowid,email,login,statut,admin) VALUES (9800,'reviewer-admin@example.test','reviewer-admin',1,1)");
  await db.query("INSERT INTO nmy5_user(rowid,email,login,statut) VALUES (9801,'review@example.test','review-a',1),(9802,'review@example.test','review-b',1)");
  await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES ('review-old','review@example.test','approved')");
  await db.query("INSERT INTO lff_access_requests(id,email,status) VALUES ('review-req','review@example.test','approved')");
  const preview = await previewIdentityResolution(db, 'review-old');
  const decision: IdentityResolutionInput = { requestId: randomUUID(), sourceId: 'review-old', canonicalId: '9801',
    evidenceHash: preview.evidenceHash, expectedDecisionId: null, evidenceReference: 'fixture-case', reason: 'Ownership verified in fixture', confirmed: true };
  const app = express(); app.use(express.json());
  const requireAuth = (req: any, _res: any, next: any) => { req.auth = { sub: '9800', role: req.header('x-role') || 'admin' }; next(); };
  registerIdentityResolutionRoutes(app, { requireAuth, getMySqlPool: async () => db });
  registerPushNotificationRoutes(app, { requireAuth, getMySqlPool: async () => db, isMySqlStateEnabled: () => true,
    resolveRequestCompanyId: async () => 'office', insertNotificationInMySql: async () => { throw Error('No real alerts allowed'); } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const post = (body: IdentityResolutionInput, role = 'admin') => fetch(url + '/api/admin/identity-resolution', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-role': role }, body: JSON.stringify(body),
  });
  try {
    await check('reviewed identity HTTP enforces admin, optimistic concurrency, replay and isolated historical aliases', async () => {
      assert.equal((await post(decision, 'hr')).status, 403);
      assert.equal((await fetch(url + '/api/admin/identity-resolution/review-old', { headers: { 'x-role': 'employee' } })).status, 403);
      const other = { ...decision, requestId: randomUUID(), canonicalId: '9802' };
      const results = await Promise.all([post(decision), post(other)]);
      assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
      const winner = results[0].status === 200 ? decision : other;
      Object.assign(decision, winner);
      const replay = await post(decision); assert.equal(replay.status, 200); assert.equal((await replay.json()).replayed, true);
      assert.equal((await post({ ...decision, reason: 'Changed payload' })).status, 409);
      const [audit] = await db.query<any[]>('SELECT * FROM lff_identity_resolution_audit WHERE source_id=?', [decision.sourceId]);
      assert.equal(audit.length, 1);
      const bulk = await loadIdentityEvidence(db);
      for (const id of ['review-old', '9801', '9802']) assert.deepEqual(await recoverAccountIdentity(db, id), bulk(id));
      assert.equal(bulk('review-old').canonicalId, winner.canonicalId);
      assert.equal(bulk(winner.canonicalId).aliases.includes('review-old'), true);
      assert.equal(bulk(winner.canonicalId === '9801' ? '9802' : '9801').aliases.includes('review-old'), false);
      assert.throws(() => bulk('access_review-req'), /Ambiguous/);
      const [raw] = await db.query<any[]>("SELECT id FROM lff_users WHERE id='review-old'"); assert.equal(raw[0].id, 'review-old');
      const revised = { ...decision, requestId: randomUUID(), expectedDecisionId: decision.requestId,
        canonicalId: decision.canonicalId === '9801' ? '9802' : '9801' };
      assert.equal((await post(revised)).status, 200);
      assert.equal((await recoverAccountIdentity(db, 'review-old')).canonicalId, revised.canonicalId);
      assert.equal((await recoverAccountIdentity(db, decision.canonicalId)).aliases.includes('review-old'), false);
      const [history] = await db.query<any[]>('SELECT * FROM lff_identity_resolution_audit WHERE request_id=?', [revised.requestId]);
      assert.equal(history[0].previous_target, decision.canonicalId);
      Object.assign(decision, revised);
    });
    await check('identity review shares attendance lock, rejects stale preview and rolls audit back on mapping failure', async () => {
      const conn = await db.getConnection();
      const lock = 'attendance:' + createHash('sha256').update(decision.canonicalId).digest('hex').slice(0, 48);
      await conn.query('SELECT GET_LOCK(?,5)', [lock]);
      let settled = false;
      const repeat = commitIdentityResolution(db, '9800', decision).finally(() => { settled = true; });
      try { await new Promise(resolve => setTimeout(resolve, 80)); assert.equal(settled, false); }
      finally { await conn.query('SELECT RELEASE_LOCK(?)', [lock]); conn.release(); }
      await repeat;
      const next = { ...decision, requestId: randomUUID(), expectedDecisionId: decision.requestId };
      const failing = new Proxy(db, { get(target, prop) {
        if (prop === 'getConnection') return async () => {
          const real = await target.getConnection();
          return new Proxy(real, { get(connection, key) {
            if (key === 'execute') return async (sql: string, params: any[]) => {
              if (sql.startsWith('INSERT INTO lff_identity_resolutions(')) throw Error('fixture mapping write failure');
              return connection.execute(sql, params);
            };
            const value = Reflect.get(connection, key); return typeof value === 'function' ? value.bind(connection) : value;
          } });
        };
        const value = Reflect.get(target, prop); return typeof value === 'function' ? value.bind(target) : value;
      } });
      await assert.rejects(commitIdentityResolution(failing, '9800', next), /fixture mapping/);
      const [audits] = await db.query<any[]>('SELECT request_id FROM lff_identity_resolution_audit WHERE request_id=?', [next.requestId]); assert.equal(audits.length, 0);
      await db.query("UPDATE lff_access_requests SET status='rejected' WHERE id='review-req'");
      await assert.rejects(commitIdentityResolution(db, '9800', next), /evidence changed/);
      await assert.rejects(recoverAccountIdentity(db, 'review-old'), /evidence changed/);
      const bulk = await loadIdentityEvidence(db); assert.throws(() => bulk('review-old'), /evidence changed/);
    });
    await check('revoked administrator cannot use stale JWT claims to review identities or read receipt status', async () => {
      await db.query('UPDATE nmy5_user SET admin=0 WHERE rowid=9800');
      assert.equal((await post(decision)).status,403);
      assert.equal((await fetch(url+'/api/admin/identity-resolution/review-old')).status,403);
      assert.equal((await fetch(url+'/api/notifications/receipts/status')).status,403);
      await assert.rejects(commitIdentityResolution(db,'9800',decision),/Current administrator access/);
      await db.query('UPDATE nmy5_user SET admin=1 WHERE rowid=9800');
    });
    await check('reviewed aliases fail closed when a candidate disappears instead of inheriting the remaining account', async () => {
      await db.query("UPDATE lff_access_requests SET status='approved' WHERE id='review-req'");
      await db.query('DELETE FROM nmy5_user WHERE rowid=?', [decision.canonicalId]);
      await assert.rejects(recoverAccountIdentity(db, 'review-old'), /evidence changed/);
      const bulk = await loadIdentityEvidence(db); assert.throws(() => bulk('review-old'), /evidence changed/);
      const remaining = decision.canonicalId === '9801' ? '9802' : '9801';
      assert.deepEqual((await recoverAccountIdentity(db, remaining)).aliases, [remaining, 'dolibarr_' + remaining]);
    });
    await check('cross-email app and access-request ID collisions cannot be approved as historical ownership', async () => {
      await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES ('access_review-req','different-owner@example.test','approved')");
      await assert.rejects(previewIdentityResolution(db,'access_review-req'),/evidence namespace/);
      const bulk=await loadIdentityEvidence(db); assert.throws(()=>bulk('access_review-req'),/Ambiguous/);
      await assert.rejects(recoverAccountIdentity(db,'access_review-req'),/Ambiguous/);
    });

    const token = 'ExpoPushToken[receipt_fixture]';
    const register = () => registerPushDevice(db, { token, userId: '9802', deviceId: 'fixture-phone', platform: 'android' });
    const registration = async () => (await db.query<PushRegistration[]>('SELECT * FROM lff_push_devices WHERE push_token=?', [token]))[0][0];
    const ticket = async (id: string) => recordPushTickets(db, [token], [await registration()], [{ id, status: 'ok' }]);
    const due = () => db.query("UPDATE lff_push_receipts SET next_check_at=DATE_SUB(NOW(3),INTERVAL 1 SECOND) WHERE status='pending'");
    const status = async (id: string) => (await db.query<any[]>('SELECT * FROM lff_push_receipts WHERE ticket_id=?', [id]))[0][0];
    const provider = (data: Record<string, any>) => (async () => new Response(JSON.stringify({ data }), { status: 200 })) as typeof fetch;
    await register();
    await check('push receipts persist provider handoff and retire only the registration that failed', async () => {
      await ticket('receipt-ok'); await ticket('receipt-invalid'); await due();
      await pollPushReceipts(db, provider({ 'receipt-ok': { status: 'ok' }, 'receipt-invalid': { status: 'error', details: { error: 'DeviceNotRegistered' } } }));
      assert.equal((await status('receipt-ok')).status, 'provider_accepted');
      assert.equal((await status('receipt-invalid')).status, 'provider_rejected');
      assert.equal(Number((await db.query<any[]>('SELECT active FROM lff_push_devices WHERE push_token=?', [token]))[0][0].active), 0);
      await register(); await ticket('receipt-old'); const before = await registration(); await register();
      assert(new Date((await registration()).last_seen_at).getTime() > new Date(before.last_seen_at).getTime());
      await due(); await pollPushReceipts(db, provider({ 'receipt-old': { status: 'error', details: { error: 'DeviceNotRegistered' } } }));
      assert.equal(Number((await db.query<any[]>('SELECT active FROM lff_push_devices WHERE push_token=?', [token]))[0][0].active), 1);
    });
    await check('push receipt workers claim once, retry provider failures, expire missing receipts and sanitize errors', async () => {
      await ticket('receipt-concurrent'); await due(); let lookups = 0;
      const fetcher = (async (_url: any, options: any) => {
        lookups++; assert.deepEqual(JSON.parse(options.body).ids, ['receipt-concurrent']);
        await new Promise(resolve => setTimeout(resolve, 30)); return new Response('{}', { status: 503 });
      }) as typeof fetch;
      await Promise.all([pollPushReceipts(db, fetcher), pollPushReceipts(db, fetcher)]);
      assert.equal(lookups, 1); assert.equal((await status('receipt-concurrent')).status, 'pending');
      assert.equal((await status('receipt-concurrent')).attempts, 1);
      await db.query("UPDATE lff_push_receipts SET created_at=DATE_SUB(NOW(3),INTERVAL 25 HOUR) WHERE ticket_id='receipt-concurrent'");
      await pollPushReceipts(db, async () => { throw Error('No expired lookup allowed'); });
      assert.equal((await status('receipt-concurrent')).status, 'unconfirmed');
      await ticket('receipt-private-error'); await due();
      await pollPushReceipts(db, provider({ 'receipt-private-error': { status: 'error', details: { error: 'secret payload' } } }));
      assert.equal((await status('receipt-private-error')).error_code, 'provider_error');
    });
    await check('expired receipt leases recover and stale workers cannot acknowledge or retire a device', async () => {
      await ticket('receipt-reclaimed'); await due();
      let started!: () => void, finish!: (value: Response) => void;
      const entered = new Promise<void>(resolve => { started = resolve; });
      const pending = pollPushReceipts(db, (async () => { started(); return new Promise<Response>(resolve => { finish = resolve; }); }) as typeof fetch);
      await entered;
      await db.query("UPDATE lff_push_receipts SET claim_token='replacement',lease_until=DATE_ADD(NOW(3),INTERVAL 2 MINUTE) WHERE ticket_id='receipt-reclaimed'");
      finish(new Response(JSON.stringify({ data: { 'receipt-reclaimed': { status:'error',details:{ error:'DeviceNotRegistered' } } } }), { status:200 }));
      await pending;
      assert.equal((await status('receipt-reclaimed')).claim_token, 'replacement');
      assert.equal(Number((await db.query<any[]>('SELECT active FROM lff_push_devices WHERE push_token=?', [token]))[0][0].active), 1);
      await db.query("UPDATE lff_push_receipts SET lease_until=DATE_SUB(NOW(3),INTERVAL 1 SECOND) WHERE ticket_id='receipt-reclaimed'");
      await pollPushReceipts(db, provider({ 'receipt-reclaimed': { status:'ok' } }));
      assert.equal((await status('receipt-reclaimed')).status, 'provider_accepted');
      assert.equal((await status('receipt-reclaimed')).attempts, 2);
    });
    await check('push receipt status exposes only aggregates to admins and immediate ticket errors respect refreshed registration', async () => {
      const old = await registration(); await register();
      await recordPushTickets(db, [token], [old], [{ status: 'error', details: { error: 'DeviceNotRegistered' } }]);
      assert.equal(Number((await db.query<any[]>('SELECT active FROM lff_push_devices WHERE push_token=?', [token]))[0][0].active), 1);
      assert.equal((await fetch(url + '/api/notifications/receipts/status', { headers: { 'x-role': 'employee' } })).status, 403);
      const response = await fetch(url + '/api/notifications/receipts/status'); assert.equal(response.status, 200);
      const body = await response.json(); assert.equal(body.windowDays, 7); assert.equal(body.counts.provider_accepted, 2);
      assert.doesNotMatch(JSON.stringify(body), /ExpoPushToken|fixture-phone|9802/);
    });
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}
