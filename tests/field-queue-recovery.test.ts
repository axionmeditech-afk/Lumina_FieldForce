import assert from 'node:assert/strict';
import test from 'node:test';
import { registerFieldTrackingRoutes } from '../server/routes/field-tracking.routes';

function harness() {
  const handlers = new Map<string, any>();
  const sessionId = '9a3ef778-9073-4e6f-9533-45adb13b24cb';
  const pointId = 'c19b060b-3b7c-4e0e-99bf-63fd67213c34';
  const point = { pointId, sessionId, sequence: 1, latitude: 23, longitude: 72, accuracy: 8,
    speed: 0, heading: null, battery: null, mocked: false, capturedAt: '2026-11-01T01:00:05.000Z', routeEligible: true, rejectionReason: null };
  let session: any = { employee_id: 'old-app', company_id: 'office' };
  let workspace = 'office', enabled = true, identityFailure = false;
  let points = new Map<string, any[]>(), staged = new Map<string, any[]>();
  const statements: { sql: string; params: any[] }[] = [];
  let rolledBack = 0;
  const pool: any = {
    query: async (sql: string) => {
      if (sql.includes("lff_identity_resolutions")) return [[]];
      if (identityFailure) throw Error('identity unavailable');
      if (sql.includes('nmy5_user')) return [[{ rowid: 51, email: 'test@example.com' }]];
      if (sql.includes('lff_users')) return [[{ id: 'old-app', email: 'test@example.com' }]];
      if (sql.includes('lff_access_requests')) return [[{ id: 'req', email: 'test@example.com' }]];
      throw Error('Unexpected identity query');
    },
    execute: async (sql: string, params: any[] = []) => {
      statements.push({ sql, params });
      if (sql.includes('lff_tracking_policy')) return [[{ enabled: enabled ? 1 : 0 }]];
      if (sql.startsWith('SELECT employee_id')) return [session ? [session] : []];
      if (sql.includes('SET ended_at=COALESCE')) {
        if (!session || !params.slice(2).includes(session.employee_id)) return [{ affectedRows: 0 }];
        session.ended_at ??= params[0]; return [{ affectedRows: 1 }];
      }
      throw Error('Unexpected pool query');
    },
    getConnection: async () => ({
      beginTransaction: async () => { staged = new Map(points); },
      commit: async () => { points = staged; }, rollback: async () => { rolledBack++; }, release: () => {},
      execute: async (sql: string, params: any[]) => {
        statements.push({ sql, params });
        if (sql.includes('INSERT INTO lff_tracking_sessions')) { session ??= { employee_id: params[2], company_id: params[1] }; return [{ affectedRows: 1 }]; }
        if (sql.includes('FOR UPDATE')) return [[session]];
        if (sql.startsWith('SELECT latitude')) return [[]];
        if (sql.includes('INSERT IGNORE INTO lff_tracking_points')) {
          if (staged.has(params[0])) return [{ affectedRows: 0 }];
          staged.set(params[0], params); return [{ affectedRows: 1 }];
        }
        if (sql.includes('SELECT point_id')) return [[{ point_id: pointId }]];
        if (sql.includes('UPDATE lff_tracking_sessions')) return [{ affectedRows: 1 }];
        throw Error('Unexpected transaction query');
      },
    }),
  };
  registerFieldTrackingRoutes({
    get: (path: string, ...args: any[]) => handlers.set(path, args.at(-1)),
    post: (path: string, ...args: any[]) => handlers.set(path, args.at(-1)), delete: () => {},
  } as any, { requireAuth: (_req, _res, next) => next(), getMySqlPool: async () => pool,
    isMySqlStateEnabled: () => true, resolveRequestCompanyId: async () => workspace,
    getRequestUser: () => ({ companyId: workspace }), findActiveAttendance: async () => null });
  async function call(path: string, body: any) {
    let status = 200, result: any;
    const res = { status: (value: number) => { status = value; return res; }, set: () => res, json: (value: any) => { result = value; return res; } };
    await handlers.get('/api/field-tracking/' + path)({ auth: { sub: '51', role: 'employee' }, params: { sessionId }, body }, res);
    return { status, body: result };
  }
  return { point, statements, points: () => points, rolledBack: () => rolledBack,
    setOwner: (id: string) => { session.employee_id = id; }, setWorkspace: (id: string) => { workspace = id; },
    removeSession: () => { session = null; }, disable: () => { enabled = false; }, failIdentity: () => { identityFailure = true; },
    upload: (owner = 'old-app', companyId = 'office') => call('locations/batch', {
      sessionId, employeeId: owner, companyId, recoverHistoricalIdentity: true, sessionStartedAt: '2026-11-01T01:00:00.000Z', points: [point],
    }),
    complete: (endedAt: string) => call('sessions/:sessionId/complete', { endedAt, recoverHistoricalIdentity: true }),
    identity: () => call('outbox/identity', {}), session: () => session,
  };
}

test('verified historical upload keeps original IDs/timestamps, retries idempotently and cannot refresh capture health', async () => {
  const h = harness(); const first = await h.upload(); assert.equal(first.status, 201);
  assert.equal(h.points().size, 1);
  const stored = h.points().get(h.point.pointId)!;
  assert.equal(stored[1], h.point.sessionId); assert.equal(stored[3], 'old-app');
  assert.equal(stored[12].toISOString(), h.point.capturedAt);
  assert.equal((await h.upload()).status, 201); assert.equal(h.points().size, 1);
  const update = h.statements.find((entry) => entry.sql.includes('SET last_accuracy='))!;
  assert.doesNotMatch(update.sql, /last_heartbeat_at|runtime_state|last_error/);
  assert.match(update.sql, /last_location_at</);
  assert.ok((await h.identity()).body.aliases.includes('access_req'));
});

test('foreign queued owners, session collisions, identity failures and admin OFF policy retain evidence', async () => {
  const other = harness(); assert.equal((await other.upload('another-user')).status, 409); assert.equal(other.points().size, 0);
  const collision = harness(); collision.setOwner('another-user');
  assert.equal((await collision.upload()).status, 409); assert.equal(collision.rolledBack(), 1); assert.equal(collision.points().size, 0);
  const unavailable = harness(); unavailable.failIdentity(); assert.equal((await unavailable.upload()).status, 503);
  const disabled = harness(); disabled.disable(); assert.equal((await disabled.upload()).status, 403);
});

test('former workspace recovery needs an owned existing session, never just a client company ID', async () => {
  const h = harness(); h.setWorkspace('new-office'); assert.equal((await h.upload()).status, 201);
  assert.equal((await h.upload('old-app', 'unrelated-office')).status, 403);
  h.removeSession(); assert.equal((await h.upload()).status, 403);
});

test('historical completion is alias-scoped, repeatable and preserves its first end time', async () => {
  const h = harness(); const end = '2026-11-01T09:00:00.000Z';
  assert.equal((await h.complete(end)).status, 200);
  assert.equal((await h.complete('2026-11-02T09:00:00.000Z')).status, 200);
  assert.equal(h.session().ended_at.toISOString(), end);
  h.setOwner('another-user'); assert.equal((await h.complete(end)).status, 404);
});
