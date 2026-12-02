import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { createHash, randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import express from 'express';
import { once } from 'node:events';
import type { Pool } from 'mysql2/promise';
import { prepareAccountAction, type AccountAction } from '../server/services/account-administration';
import { isStoredSessionActive } from '../server/services/account-controls';
import { recoverAccountIdentity } from '../server/services/identity-recovery';
import { commitAttendanceReview } from '../server/services/attendance-delivery';

/** Generated loopback MySQL fixture only; does not read production configuration. */
export async function runAccountActionChecks(db: Pool, check: (name: string, work: () => Promise<void>) => Promise<void>) {
  const output = await build({ stdin: { contents: `export * from './server/services/attendance-lock'; export * from './server/services/account-administration'; export * from './server/routes/users.routes';`, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    plugins: [{ name: 'fixture', setup(b) { b.onResolve({ filter: /mysql-state$/ }, () => ({ path: 'fixture-mysql', external: true })); } }] });
  const requireModule = createRequire(import.meta.url);
  const runtime = () => {
    const module = { exports: {} as any };
    runInNewContext(output.outputFiles[0].text, { module, exports: module.exports, console, Date, Error, Promise,
      require: (name: string) => name === 'fixture-mysql' ? { getMySqlPool: async () => db, isMySqlStateEnabled: () => true } : requireModule(name) });
    return module.exports;
  };
  const a = runtime(), b = runtime();
  const act = (runtime: any, input: AccountAction) => runtime.withAttendanceLock(input.targetId,
    () => runtime.commitAccountAction(runtime.attendanceConnection.getStore(), input), { allowDeactivated: true });
  await db.query(`CREATE TABLE IF NOT EXISTS lff_auth_sessions(user_id VARCHAR(64) PRIMARY KEY,email VARCHAR(191),device_id VARCHAR(191),token_hash VARCHAR(128),is_active TINYINT DEFAULT 1,updated_at DATETIME,last_logout_at DATETIME)`);
  await db.query("INSERT INTO nmy5_user(rowid,email,login,statut,admin) VALUES (9700,'action-admin@example.test','action-admin',1,1),(9701,'action@example.test','action-a',1,0),(9702,'other-action@example.test','action-b',1,0)");
  await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES ('action-old','action@example.test','approved'),('request-app','app-only@example.test','approved')");
  await db.query("INSERT INTO lff_access_requests(id,email,status,approved_role) VALUES ('action-request','action@example.test','approved','employee'),('only-request','only-request@example.test','approved','employee')");
  await prepareAccountAction(db, 'deactivate');
  await db.query(`CREATE TABLE IF NOT EXISTS lff_geofences(id VARCHAR(64) PRIMARY KEY,assigned_employee_ids_json LONGTEXT,updated_at DATETIME)`);
  await db.query(`INSERT INTO lff_geofences(id,assigned_employee_ids_json) VALUES ('action-zone',?)`, [JSON.stringify(['9701','action-old','access_action-request','9702','action@example.test'])]);
  const base: AccountAction = { action: 'reset_session', targetId: 'action-old', actorId: '9700', email: 'action@example.test', requestId: randomUUID() };
  const seedSessions = async () => {
    for (const id of ['9701','dolibarr_9701','action-old','access_action-request','9702']) await db.query(`INSERT INTO lff_auth_sessions(user_id,email,device_id,token_hash,is_active) VALUES (?,'shared-untrusted@example.test','phone',?,1) ON DUPLICATE KEY UPDATE is_active=1`, [id, createHash('sha256').update('fixture-token').digest('hex')]);
  };
  await seedSessions();
  await check('account reset resolves historical aliases and isolates shared session emails; replay cannot revoke a new session', async () => {
    assert.equal(await isStoredSessionActive(db, { sub: '9701', deviceId: 'phone' }, 'fixture-token'), true);
    await act(a, base);
    assert.equal(await isStoredSessionActive(db, { sub: '9701', deviceId: 'phone' }, 'fixture-token'), false);
    assert.equal(await isStoredSessionActive(db, { sub: '9702', deviceId: 'phone' }, 'fixture-token'), true);
    const [rows] = await db.query<any[]>("SELECT user_id,is_active FROM lff_auth_sessions WHERE user_id<>'9702'");
    assert(rows.every(row => Number(row.is_active) === 0));
    await seedSessions();
    assert.equal((await act(b, base)).replayed, true);
    assert.equal(await isStoredSessionActive(db, { sub: '9701', deviceId: 'phone' }, 'fixture-token'), true);
    assert.equal(await isStoredSessionActive(db, { sub: '9701', deviceId: 'other' }, 'fixture-token'), false);
    assert.equal(await isStoredSessionActive(db, { sub: '9701', deviceId: 'phone' }, 'wrong-token'), false);
  });
  await check('account actions reject stale identity, missing IDs, self-targets, stale administrator claims and reused operation IDs', async () => {
    for (const override of [{ targetId: 'absent' }, { email: 'wrong@example.test' }, { targetId: '9700', email: '' }, { actorId: '9702' }, { action: 'deactivate' as const }]) {
      await assert.rejects(act(a, { ...base, ...override }));
    }
    assert.equal(await isStoredSessionActive(db, { sub: '9701', deviceId: 'phone' }, 'fixture-token'), true);
  });
  await check('actual reset/delete HTTP routes enforce authoritative IDs and current administrator authority', async () => {
    const app = express(); app.use(express.json());
    a.registerUserRoutes(app, { getMySqlPool: async () => db, removeAuthUserByEmail: () => {}, getRequestUser: () => null,
      requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: req.header('x-actor') || '9700', role: 'admin' }; next(); },
      requireRoles: () => (_req: any, _res: any, next: any) => next() });
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/api/users/`;
    const request = (target: string, body: any, actor = '9700', method = 'POST') => fetch(url + target + (method === 'POST' ? '/reset-session' : ''), {
      method, headers: { 'content-type': 'application/json', 'x-actor': actor }, body: JSON.stringify(body),
    });
    try {
      assert.equal((await request('action-old', { email: 'wrong@example.test' })).status, 409);
      assert.equal((await request('absent', { email: 'action@example.test' })).status, 404);
      assert.equal((await request('9701', {}, '9702')).status, 403);
      assert.equal((await request('9700', {}, '9700', 'DELETE')).status, 400);
      const response = await request('action-old', { email: base.email, requestId: base.requestId });
      assert.equal(response.status, 200); assert.equal((await response.json()).reset.replayed, true);
    } finally { server.close(); server.closeAllConnections(); }
  });
  await db.query(`INSERT INTO lff_attendance(id,user_id,user_name,company_id,type,timestamp,approval_status) VALUES
    ('action-open-one','action-old','Fixture','office','checkin','2026-12-02 02:00:00','approved'),
    ('action-open-two','access_action-request','Fixture','other','checkin','2026-12-02 03:00:00','approved')`);
  const deactivation: AccountAction = { ...base, action: 'deactivate', requestId: randomUUID() };
  await check('deactivation audit failure rolls back sessions, account status, tombstones and attendance together', async () => {
    await db.query("CREATE TRIGGER account_audit_failure BEFORE INSERT ON lff_account_action_audit FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture audit failure'");
    try { await assert.rejects(act(a, deactivation), /fixture audit failure/); }
    finally { await db.query('DROP TRIGGER account_audit_failure'); }
    const [controls] = await db.query<any[]>('SELECT * FROM lff_account_controls'); assert.equal(controls.length, 0);
    const [closes] = await db.query<any[]>("SELECT id FROM lff_attendance WHERE action_source='account_deactivation'"); assert.equal(closes.length, 0);
    assert.equal(await isStoredSessionActive(db, { sub: '9701', deviceId: 'phone' }, 'fixture-token'), true);
    const [status] = await db.query<any[]>('SELECT statut FROM nmy5_user WHERE rowid=9701'); assert.equal(Number(status[0].statut), 1);
  });
  await check('concurrent deactivation closes each open workspace once, preserves identity evidence and blocks later attendance/login work', async () => {
    await Promise.all([act(a, deactivation), act(b, deactivation)]);
    const [closes] = await db.query<any[]>("SELECT * FROM lff_attendance WHERE action_source='account_deactivation'");
    assert.equal(closes.length, 2);
    for (const row of closes) { assert.equal(row.approval_status, 'pending'); assert.equal(Number(row.requires_review), 1); assert.equal(row.event_status, 'auto_closed_needs_review'); assert.equal(row.source, 'synced'); assert.equal(row.lat, null); }
    assert.equal((await recoverAccountIdentity(db, 'action-old')).canonicalId, '9701');
    const [zones] = await db.query<any[]>("SELECT assigned_employee_ids_json FROM lff_geofences WHERE id='action-zone'");
    assert.deepEqual(JSON.parse(zones[0].assigned_employee_ids_json), ['9702','action@example.test']);
    await assert.rejects(a.withAttendanceLock('access_action-request', async () => { throw Error('must not enter'); }), /deactivated/);
    assert.equal(await isStoredSessionActive(db, { sub: '9701', deviceId: 'phone' }, 'fixture-token'), false);
    await act(a, { ...deactivation, requestId: randomUUID() });
    const [again] = await db.query<any[]>("SELECT id FROM lff_attendance WHERE action_source='account_deactivation'"); assert.equal(again.length, 2);
  });
  await check('approved app-only and request-only accounts deactivate without destroying historical identity sources', async () => {
    for (const targetId of ['request-app','access_only-request']) {
      await act(a, { action: 'deactivate', targetId, actorId: '9700', requestId: randomUUID() });
      const [controls] = await db.query<any[]>('SELECT user_id FROM lff_account_controls WHERE user_id=?', [targetId]); assert.equal(controls.length, 1);
      assert.equal((await recoverAccountIdentity(db, targetId)).canonicalId, targetId);
    }
  });
  await check('deactivated-account attendance remains reviewable and queues payroll only after explicit approval', async () => {
    const [rows] = await db.query<any[]>("SELECT * FROM lff_attendance WHERE action_source='account_deactivation' ORDER BY id LIMIT 1");
    const row = rows[0];
    const [before] = await db.query<any[]>('SELECT attendance_id FROM lff_attendance_delivery WHERE attendance_id=?', [row.id]); assert.equal(before.length, 0);
    await a.withAttendanceLock('9701', async () => {
      const saved = await commitAttendanceReview(a.attendanceConnection.getStore(), { id: row.id, userId: row.user_id, userName: row.user_name,
        companyId: row.company_id, type: 'checkout', timestamp: row.timestamp.toISOString(), actionSource: 'account_deactivation', approvalStatus: 'pending', requiresReview: true },
      'approved', '9700', 'Fixture reviewer', 'Fixture review only'); assert.equal(saved, true);
    }, { allowDeactivated: true });
    const [after] = await db.query<any[]>('SELECT user_id FROM lff_attendance_delivery WHERE attendance_id=?', [row.id]);
    assert.equal(after.length, 1); assert.equal(after[0].user_id, '9701');
  });
  await check('deactivating one numeric account with a shared email preserves the other current account', async () => {
    await db.query("INSERT INTO nmy5_user(rowid,email,login,statut,admin) VALUES (9703,'duplicate-action@example.test','duplicate-a',1,0),(9704,'duplicate-action@example.test','duplicate-b',1,0)");
    await act(a, { action: 'deactivate', targetId: 'dolibarr_9703', email: 'duplicate-action@example.test', actorId: '9700', requestId: randomUUID() });
    const [rows] = await db.query<any[]>('SELECT rowid,statut FROM nmy5_user WHERE rowid IN (9703,9704) ORDER BY rowid');
    assert.deepEqual(rows.map(row => Number(row.statut)), [0, 1]);
    assert.equal((await recoverAccountIdentity(db, '9704')).aliases.includes('9703'), false);
  });
}
