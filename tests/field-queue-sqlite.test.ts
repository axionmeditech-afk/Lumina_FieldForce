import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { transformSync } from 'esbuild';
import { registerFieldTrackingRoutes } from '../server/routes/field-tracking.routes';
import { toMumbaiDateKey } from '../lib/ist-time';
import * as captureArchive from '../lib/field-tracking/tracking/capture-archive';
import * as uploadDiagnostics from '../lib/field-tracking/tracking/upload-diagnostics';

test('real SQLite queue queries select verified owners only, preserve ordering, and reject an empty scope', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const adapter: any = {
    execAsync: async (sql: string) => sqlite.exec(sql),
    runAsync: async (sql: string, ...params: any[]) => sqlite.prepare(sql).run(...params),
    getAllAsync: async (sql: string, ...params: any[]) => sqlite.prepare(sql).all(...params),
    getFirstAsync: async (sql: string, ...params: any[]) => sqlite.prepare(sql).get(...params),
    withExclusiveTransactionAsync: async (work: any) => {
      sqlite.exec('BEGIN IMMEDIATE');
      try { await work(adapter); sqlite.exec('COMMIT'); } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  };
  const module = { exports: {} as any };
  runInNewContext(transformSync(readFileSync('lib/field-tracking/tracking/database.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Date, Promise, Error, setTimeout,
    require: (name: string) => { if(name==='./upload-diagnostics')return uploadDiagnostics;if(name==='./capture-archive')return captureArchive;assert.equal(name, 'expo-sqlite'); return { openDatabaseAsync: async () => adapter }; },
  });
  const db = module.exports;
  try {
    await db.getDatabase();
    await db.setState('last_captured_at','old-fix');await db.setState('last_tracker_error','old-error');
    await db.setState('capture_diagnostics','old-diagnostics');await db.setState('last_heartbeat_attempt_at','old-attempt');
    for (const owner of ['old', 'current', 'unrelated']) {
      await db.setState('last_sync_error','old-sync-error');await db.setState('last_upload_attempt_at','old-upload');
      await db.createSession({ id: owner, employeeId: owner, companyId: 'office', startedAt: '2026-12-01T01:00:00Z', endedAt: null, status: 'active' });
      assert.equal(await db.getState('last_sync_error'),'');assert.equal(await db.getState('last_upload_attempt_at'),'');
      assert.equal(await db.getState('last_captured_at'),'');assert.equal(await db.getState('last_tracker_error'),'');
      assert.equal(await db.getState('capture_diagnostics'),'');assert.equal(await db.getState('last_heartbeat_attempt_at'),'');
      assert.equal(await db.setActiveSessionStates('missing', {last_heartbeat_error:'obsolete'}),false);
      assert.equal(await db.getState('last_heartbeat_error'),'');
      assert.equal(await db.setActiveSessionStates(owner, {last_heartbeat_error:'current'}),true);
      assert.equal(await db.getState('last_heartbeat_error'),'current');
      for (let i = 0; i < 2; i++) await db.insertPointWithNextSequence({
        pointId: owner + '-' + i, sessionId: owner, latitude: 23, longitude: 72, accuracy: 8,
        speed: 0, heading: null, battery: null, mocked: false, capturedAt: '2026-12-01T01:00:0' + i + 'Z', syncedAt: null, routeEligible: true, rejectionReason: null,
      });
      await db.completeActiveSession('2026-12-01T09:00:00Z', owner);
      assert.equal(await db.setActiveSessionStates(owner,{last_heartbeat_error:'late'}),false);
      assert.equal(await db.getState('last_heartbeat_error'),'current');
    }
    assert.deepEqual([...await db.getPendingOwners()].sort(), ['current', 'old', 'unrelated']);
    const first = await db.getPendingBatch(1, ['old', 'current']);
    assert.equal(first.length, 1); assert.equal(first[0].pointId, 'old-0');
    await db.acknowledgePoints(['old-0'], '2026-12-02T01:00:00Z');
    const next = await db.getPendingBatch(20, ['old', 'current']);
    assert.equal(next[0].pointId, 'old-1'); assert.equal(next[0].sequence, 2);
    assert.equal(next[0].capturedAt, '2026-12-01T01:00:01Z');
    const ends = await db.getPendingSessionEnds(['old', 'current']);
    assert.deepEqual([...ends].map((end: any) => end.sessionId).sort(), ['current', 'old']);
    await assert.rejects(db.getPendingBatch(10, []), /owner_required/);
    await assert.rejects(db.getPendingSessionEnds([]), /owner_required/);
    assert.equal((await db.getPendingBatch(10, 'unrelated')).length, 2);
    assert.equal(await db.countPending(['old', 'current']), 3);
    assert.equal(await db.getOldestPendingAt(['old', 'current']), '2026-12-01T01:00:00Z');
    await assert.rejects(db.countPending([]), /owner_required/);
    await assert.rejects(db.getOldestPendingAt([]), /owner_required/);
    const binding={id:'attendance-proof',userId:'proof-owner',companyId:'office',timestamp:'2026-12-01T01:00:00Z'};
    const segment={id:'atomic-base',employeeId:'proof-owner',companyId:'office',startedAt:'2026-12-01T01:00:00Z',endedAt:null,status:'active'};
    await db.createSession(segment,binding);
    assert.equal(await db.getState('tracking_attendance:atomic-base'),binding.id);
    assert.deepEqual(JSON.parse(await db.getState('tracking_attendance_context:atomic-base')),binding);
    const run=adapter.runAsync;
    adapter.runAsync=async(sql:string,...params:any[])=>{
      if(params[0]==='tracking_attendance_context:atomic-new')throw Error('binding write failed');
      return run(sql,...params);
    };
    await assert.rejects(db.createSession({...segment,id:'atomic-new'},binding),/binding write failed/);
    assert.equal((await db.getActiveSession()).id,'atomic-base');
    assert.equal(await db.getSession('atomic-new'),null);
    assert.equal(await db.getState('tracking_attendance:atomic-new'),null);
    adapter.runAsync=run;
    await assert.rejects(db.createSession({...segment,id:'atomic-new'},{...binding,userId:'another'}),/invalid_tracking_attendance_binding/);
    assert.equal((await db.getActiveSession()).id,'atomic-base');
    await db.createSession({...segment,id:'atomic-new'},binding);
    assert.equal((await db.getActiveSession()).id,'atomic-new');
    assert.equal(await db.getState('tracking_attendance:atomic-new'),binding.id);
  } finally { sqlite.close(); }
});

test('late recovery of an older active session cannot hide the current session in the live directory', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const today = new Date(toMumbaiDateKey(new Date()) + 'T00:00:00+05:30');
  const sqlDate = (date: Date) => date.toISOString().slice(0, 19).replace('T', ' ');
  sqlite.exec(`CREATE TABLE lff_tracking_sessions (id TEXT, company_id TEXT, employee_id TEXT, status TEXT,
    started_at TEXT, updated_at TEXT, last_heartbeat_at TEXT, last_location_at TEXT, runtime_state TEXT,
    pending_points INT, last_error TEXT, sampling_profile TEXT, last_gap_seconds INT, gap_count INT);
    CREATE TABLE lff_tracking_points (point_id TEXT, session_id TEXT, route_eligible INT, rejection_reason TEXT,
    sequence_no INT, latitude REAL, longitude REAL, accuracy REAL, speed REAL, heading REAL, battery INT, captured_at TEXT, created_at TEXT);`);
  const insert = sqlite.prepare("INSERT INTO lff_tracking_sessions(id, company_id, employee_id, status, started_at, updated_at) VALUES (?, 'office', '51', 'active', ?, ?)");
  insert.run('current', sqlDate(new Date(+today + 3600_000)), sqlDate(new Date(+today + 7200_000)));
  insert.run('old-recovered', sqlDate(new Date(+today - 86400_000)), sqlDate(new Date(+today + 7300_000)));
  let handler: any;
  const pool: any = { query: async () => [[]], execute: async (sql: string, params: any[]) => {
    if (sql.includes('FROM lff_attendance')) return [[{ attendance_id: 'a', employee_id: '51', company_id: 'office', attendance_type: 'checkin' }]];
    if (sql.includes('FROM lff_tracking_sessions s')) return [sqlite.prepare(sql).all(...params)];
    return [[]];
  } };
  registerFieldTrackingRoutes({ get: (path: string, ...handlers: any[]) => { if (path === '/api/field-tracking/employees') handler = handlers.at(-1); }, post: () => {}, delete: () => {} } as any,
    { requireAuth: (_req, _res, next) => next(), getMySqlPool: async () => pool, isMySqlStateEnabled: () => true,
      resolveRequestCompanyId: async () => 'office', getRequestUser: () => ({ companyId: 'office' }), findActiveAttendance: async () => null });
  try {
    let body: any;
    const res = { set: () => res, json: (value: any) => { body = value; } };
    await handler({ auth: { sub: 'manager', role: 'manager' }, query: {} }, res);
    assert.equal(body.employees[0].session_id, 'current');
  } finally { sqlite.close(); }
});
