import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { registerFieldTrackingRoutes, getFieldVisitRemoteCheckInEligibility } from '../server/routes/field-tracking.routes';
import { toMumbaiDateKey } from '../lib/ist-time';

async function harness() {
  let user = '51', workspace = 'office', identityFails = false;
  const queries: { sql: string; params: any[] }[] = [];
  const assignment: any = { id: 'visit', employee_id: 'old-app', company_id: 'office', status: 'pending',
    place_id: 'test', place_name: 'Test destination', latitude: 23, longitude: 72, queue_order: 1,
    scheduled_date: toMumbaiDateKey(new Date()), scheduled_time: '00:00:00', created_at: new Date() };
  const pool: any = {
    query: async (sql: string, params: any[] = []) => {
      if (identityFails) throw Error('identity unavailable');
      const rows = sql.includes('nmy5_user') ? [{ rowid: 51, email: 'worker@example.test' }, { rowid: 52, email: 'other@example.test' }]
        : sql.includes('lff_users') ? [{ id: 'old-app', email: 'worker@example.test' }]
        : [{ id: 'req', email: 'worker@example.test' }];
      return [rows.filter((row: any) => sql.includes('LOWER(TRIM(email))') ? row.email === params[0] : String(row.rowid || row.id) === params[0])];
    },
    execute: async (sql: string, params: any[] = []) => {
      queries.push({ sql, params });
      if (sql.startsWith('UPDATE lff_place_assignments assignment')) throw Error('Historical rows must never be rewritten');
      if (sql.includes('SET scheduled_date=COALESCE')) return [{ affectedRows: 0 }];
      if (sql.includes('FROM information_schema')) return [[{ exists: 1 }]];
      if (sql.includes('lff_place_assignments') && sql.startsWith('SELECT')) {
        if (sql.includes("status='in_progress' AND id<>")) return [[]];
        if (sql.includes('employee_id IN') && !params.includes(assignment.employee_id)) return [[]];
        if (sql.includes('company_id=?') && !params.includes(assignment.company_id)) return [[]];
        if (sql.includes("status='pending'") && assignment.status !== 'pending') return [[]];
        return [[{ ...assignment }]];
      }
      if (sql.startsWith('UPDATE lff_place_assignments')) {
        assert.ok(params.includes('old-app')); assert.match(sql, /employee_id IN/);
        if (sql.includes("SET status='in_progress'")) assignment.status = 'in_progress';
        if (sql.includes("SET status='completed'")) assignment.status = 'completed';
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM lff_tracking_sessions')) return [[{ id: 'session', employee_id: 'old-app', company_id: 'office' }]];
      return [[]]; // Schema setup and empty supervisor push-token directory.
    },
    getConnection: async () => ({ execute: pool.execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} }),
  };
  const app = express(); app.use(express.json());
  registerFieldTrackingRoutes(app, {
    requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: user, role: 'employee' }; next(); },
    getMySqlPool: async () => pool, isMySqlStateEnabled: () => true,
    resolveRequestCompanyId: async () => workspace,
    getRequestUser: () => ({ companyId: workspace, companyIds: [workspace] }),
    findActiveAttendance: async () => ({ id: 'attendance', userId: user, userName: 'Test', companyId: workspace, type: 'checkin', timestamp: new Date().toISOString() }),
  });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const request = async (path: string, body?: any) => {
    const res = await fetch(`http://127.0.0.1:${address.port}/api/field-tracking${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
    return { status: res.status, body: await res.json() as any };
  };
  return { pool, request, assignment, queries, setUser: (value: string) => { user = value; },
    setWorkspace: (value: string) => { workspace = value; }, failIdentity: () => { identityFails = true; },
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}
const samples = () => ({ samples: [10000, 5000, 0].map((age) => ({ latitude: 23, longitude: 72, accuracy: 8,
  capturedAt: new Date(Date.now() - age).toISOString(), mocked: false })) });

test('canonical and approved-request users retain historical visits, eligibility and session access', async () => {
  const h = await harness();
  try {
    for (const user of ['51', 'access_req']) {
      h.setUser(user);
      const list = await h.request('/assignments?companyId=office');
      assert.equal(list.status, 200); assert.equal(list.body.assignments.length, 1);
      assert.equal((await getFieldVisitRemoteCheckInEligibility(h.pool, user, h.assignment.scheduled_date, 'office')).visitCount, 1);
      assert.equal((await h.request('/sessions/session/matched-route')).status, 200);
    }
    h.setUser('52');
    assert.equal((await h.request('/assignments?companyId=office')).body.assignments.length, 0);
    assert.equal((await h.request('/sessions/session/matched-route')).status, 404);
    assert.equal((await h.request('/assignments/visit/start', samples())).status, 404);
    h.setUser('51'); h.setWorkspace('other');
    assert.equal((await h.request('/assignments?companyId=other')).body.assignments.length, 0);
    const mismatch = await h.request('/assignments/visit/start', samples());
    assert.equal(mismatch.status, 403); assert.equal(mismatch.body.code, 'CHECK_IN_WORKSPACE_MISMATCH');
    h.failIdentity();
    assert.equal((await h.request('/assignments?companyId=other')).status, 503);
    assert.equal(h.queries.filter((q) => q.sql.startsWith('UPDATE lff_place_assignments') && !q.sql.includes('SET scheduled_date=COALESCE')).length, 0);
  } finally { await h.close(); }
});

test('historical visit arrive/start/complete retain GPS validation and original ownership', async () => {
  const h = await harness();
  try {
    h.setUser('access_req');
    const invalid = samples(); invalid.samples.forEach((sample) => { sample.mocked = true; });
    assert.equal((await h.request('/assignments/visit/arrive', invalid)).status, 409);
    assert.equal((await h.request('/assignments/visit/arrive', samples())).status, 200);
    assert.equal((await h.request('/assignments/visit/start', samples())).status, 200);
    assert.equal(h.assignment.status, 'in_progress');
    assert.equal((await h.request('/assignments/visit/start', samples())).status, 404);
    assert.equal((await h.request('/assignments/visit/complete', samples())).status, 200);
    assert.equal(h.assignment.status, 'completed');
    assert.equal((await h.request('/assignments/visit/complete', samples())).status, 404);
    assert.equal(h.assignment.employee_id, 'old-app');
  } finally { await h.close(); }
});
