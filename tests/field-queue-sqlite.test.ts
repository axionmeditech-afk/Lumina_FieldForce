import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { transformSync } from 'esbuild';
import { registerFieldTrackingRoutes } from '../server/routes/field-tracking.routes';
import { toMumbaiDateKey } from '../lib/ist-time';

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
    require: (name: string) => { assert.equal(name, 'expo-sqlite'); return { openDatabaseAsync: async () => adapter }; },
  });
  const db = module.exports;
  try {
    await db.getDatabase();
    for (const owner of ['old', 'current', 'unrelated']) {
      await db.createSession({ id: owner, employeeId: owner, companyId: 'office', startedAt: '2026-12-01T01:00:00Z', endedAt: null, status: 'active' });
      for (let i = 0; i < 2; i++) await db.insertPointWithNextSequence({
        pointId: owner + '-' + i, sessionId: owner, latitude: 23, longitude: 72, accuracy: 8,
        speed: 0, heading: null, battery: null, mocked: false, capturedAt: '2026-12-01T01:00:0' + i + 'Z', syncedAt: null, routeEligible: true, rejectionReason: null,
      });
      await db.completeActiveSession('2026-12-01T09:00:00Z', owner);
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
