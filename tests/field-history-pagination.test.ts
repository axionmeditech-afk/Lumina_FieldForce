import assert from 'node:assert/strict';
import test from 'node:test';
import { readHistoryPage } from '../server/services/history-pagination';
import { loadDailyHistory, type DailyPage } from '../lib/field-tracking/admin/history-loader';
import { summarizeTrackingDay, mapKpiPoint } from '../lib/field-tracking/history-metrics';

function store(size: number) {
  const snapshot = new Date();
  const start = new Date('2026-12-01T00:00:00Z');
  const rows = Array.from({ length: size }, (_, i) => ({ session_id: i % 2 ? 'b' : 'a', sequence_no: i + 1,
    latitude: 23, longitude: 72, accuracy: 8, speed: 0, route_eligible: 1,
    captured_at: new Date(start.getTime() + Math.floor(i / 2) * 1000), created_at: snapshot }));
  const calls: string[] = [];
  let released = 0, rolledBack = 0;
  const pool: any = { getConnection: async () => ({
    query: async (sql: string) => { calls.push(sql); return [[{ snapshot }]]; },
    beginTransaction: async () => {}, commit: async () => {},
    rollback: async () => { rolledBack++; }, release: () => { released++; },
    execute: async (sql: string, params: any[]) => {
      calls.push(sql);
      assert.equal(params[0], 'office'); assert.equal(params[1], 'old-user');
      assert.match(sql, /company_id=\? AND employee_id IN \(\?\)/);
      const eligible = rows.filter((row) => row.created_at <= params[4]);
      if (sql.startsWith('SELECT COUNT')) return [[{ total: eligible.length }]];
      const after = params.length > 5 ? { captured_at: params[5], session_id: params[7], sequence_no: params[10] } : null;
      const compare = (a: any, b: any) => a.captured_at - b.captured_at || a.session_id.localeCompare(b.session_id) || a.sequence_no - b.sequence_no;
      return [eligible.filter((row) => !after || compare(row, after) > 0).sort(compare).slice(0, Number(sql.match(/LIMIT (\d+)/)![1]))];
    },
  }) };
  const input = { companyId: 'office', aliases: ['old-user'], start, end: new Date('2026-12-02T00:00:00Z'), pageSize: 2000 };
  return { pool, input, rows, calls, released: () => released, rolledBack: () => rolledBack };
}

test('keyset history retrieves beyond 30000 fixes without losing tied timestamps or duplicating points', async () => {
  const h = store(30003); const ids: string[] = []; let cursor: string | undefined;
  do {
    const page = await readHistoryPage(h.pool, { ...h.input, cursor });
    ids.push(...page.rows.map((row) => row.session_id + ':' + row.sequence_no));
    cursor = page.pagination.nextCursor ?? undefined;
  } while (cursor);
  assert.equal(ids.length, 30003); assert.equal(new Set(ids).size, 30003);
  assert.equal(h.released(), 16); assert.equal(h.rolledBack(), 0);
  assert.ok(h.calls.every((sql) => !sql.includes('OFFSET')));
});

test('cursor cannot cross workspace/date/identity and late commits require restart instead of omission', async () => {
  const h = store(3); const page = await readHistoryPage(h.pool, { ...h.input, pageSize: 1 });
  const cursor = page.pagination.nextCursor!;
  for (const change of [{ companyId: 'other' }, { aliases: ['other-user'] }, { end: new Date('2026-12-03') }]) {
    await assert.rejects(readHistoryPage(h.pool, { ...h.input, ...change, cursor }), /changed or expired/);
  }
  // Simulate a transaction that began before the snapshot but committed after page one.
  h.rows.push({ ...h.rows[0], sequence_no: 99 });
  await assert.rejects(readHistoryPage(h.pool, { ...h.input, cursor }), { code: 'HISTORY_CHANGED' });
  assert.equal(h.rolledBack(), 1); assert.equal(h.released(), 2);
});

test('post-snapshot offline arrivals are deferred to the next traversal', async () => {
  const h = store(3); const first = await readHistoryPage(h.pool, { ...h.input, pageSize: 1 });
  h.rows.push({ ...h.rows[0], sequence_no: 100, created_at: new Date(Date.parse(first.pagination.snapshot) + 1) });
  const next = await readHistoryPage(h.pool, { ...h.input, cursor: first.pagination.nextCursor! });
  assert.equal(next.pagination.total, 3); assert.equal(next.rows.length, 2);
});

function page(rawPoints: any[], total: number, nextCursor: string | null): DailyPage {
  return { date: '2026-12-01', attendance: [], points: [], kpis: { nextVisit: null } as any,
    rawPoints, pagination: { snapshot: '2026-12-02T00:00:00Z', total, nextCursor, pageSize: 2 },
    coverage: { complete: false, pointLimit: 2, returnedRawPoints: rawPoints.length, reason: 'point_limit' } };
}
const url = '/daily?date=2026-12-01&tzOffsetMinutes=0';
test('page assembly calculates a halt crossing page boundaries once using all raw evidence', async () => {
  const h = store(4);
  const raw = h.rows.map((row, i) => mapKpiPoint({ ...row, session_id: 'one', captured_at: new Date('2026-12-01T04:00:00Z').getTime() + i * 100_000 }));
  // mapKpiPoint accepts DB dates/strings, not raw millisecond strings.
  raw.forEach((point, i) => { point.capturedAt = Date.parse('2026-12-01T04:00:00Z') + i * 100_000; });
  let calls = 0;
  const result = await loadDailyHistory(url, 'test', async <T>() => (++calls === 1 ? page(raw.slice(0, 2), 4, 'two') : page(raw.slice(2), 4, null)) as T, () => true);
  const expected = summarizeTrackingDay(raw, '2026-12-01', 0);
  assert.equal(result.coverage?.complete, true); assert.equal(result.kpis.haltCount, 1);
  assert.equal(result.kpis.haltSeconds, expected.haltSeconds); assert.equal(result.kpis.distanceMetres, expected.distanceMetres);
});

test('failed, duplicated and obsolete pages never publish a falsely complete route', async () => {
  const raw = [mapKpiPoint(store(1).rows[0])];
  let calls = 0;
  await assert.rejects(loadDailyHistory(url, 'test', async <T>() => {
    if (++calls === 2) throw Error('offline'); return page(raw, 2, 'two') as T;
  }, () => true), /offline/);
  calls = 0;
  await assert.rejects(loadDailyHistory(url, 'test', async <T>() => page(raw, 2, ++calls === 1 ? 'two' : null) as T, () => true), /Duplicate/);
  await assert.rejects(loadDailyHistory(url, 'test', async <T>() => page([], 0, null) as T, () => false), /selection changed/);
});

test('a changed snapshot restarts once and rejects repeated churn', async () => {
  let calls = 0;
  const result = await loadDailyHistory(url, 'test', async <T>() => {
    if (++calls === 1) throw Object.assign(Error('changed'), { code: 'HISTORY_CHANGED' });
    return page([], 0, null) as T;
  }, () => true);
  assert.equal(result.coverage?.complete, true); assert.equal(calls, 2);
  await assert.rejects(loadDailyHistory(url, 'test', async () => { throw Object.assign(Error('changed'), { code: 'HISTORY_CHANGED' }); }, () => true), /changed/);
});

test('normal days stay compact and older servers cannot silently claim complete coverage', async () => {
  let calls = 0;
  const compact: any = { date: '2026-12-01', points: [], attendance: [], kpis: {}, coverage: { complete: true } };
  const result = await loadDailyHistory(url, 'test', async <T>() => { calls++; return compact as T; }, () => true);
  assert.equal(calls, 1); assert.equal(result.coverage?.complete, true);
  delete compact.coverage;
  const legacy = await loadDailyHistory(url, 'test', async <T>() => compact as T, () => true);
  assert.equal(legacy.coverage?.complete, false); assert.equal(legacy.coverage?.reason, 'server_version');
  compact.coverage = { complete: false, reason: 'point_limit' }; calls = 0;
  const truncated = await loadDailyHistory(url, 'test', async <T>() => { calls++; return compact as T; }, () => true);
  assert.equal(calls, 2); assert.equal(truncated.coverage?.complete, false);
});
