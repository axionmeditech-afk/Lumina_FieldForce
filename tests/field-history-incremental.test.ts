import assert from 'node:assert/strict';
import test from 'node:test';
import { loadDailyHistory, type DailyPage } from '../lib/field-tracking/admin/history-loader';
import type { KpiPoint } from '../lib/field-tracking/history-metrics';

const url = '/daily?date=2026-12-01&companyId=test&tzOffsetMinutes=0';
const current = () => true;
const point = (sequence: number, minute: number): KpiPoint => ({ sessionId: 'test-session', sequence,
  capturedAt: Date.parse('2026-12-01T04:00:00Z') + minute * 60000,
  latitude: 23 + minute * 0.0001, longitude: 72, accuracy: 8, speed: 1,
  routeEligible: true, rejectionReason: null });
function page(raw: KpiPoint[], revision: string, delta = false, sourceTotal = raw.length): DailyPage {
  return { date: '2026-12-01', points: [], attendance: [], kpis: { nextVisit: null } as any,
    rawPoints: raw, pagination: { total: raw.length, sourceTotal, revision, delta, nextCursor: null,
      snapshot: '2026-12-02T00:00:00Z', pageSize: 2000 },
    coverage: { complete: true, pointLimit: 2000, returnedRawPoints: raw.length, reason: null } };
}
const response = (data: DailyPage) => async <T>() => data as T;

test('unchanged compact refresh reuses geometry while updating attendance and health metadata', async () => {
  const compact: DailyPage = { ...page([], 'r1'), revision: 'r1', points: [{ pointId: 'old' }] as any };
  delete compact.pagination;
  const base = await loadDailyHistory(url, 'test', response(compact), current);
  const result = await loadDailyHistory(url, 'test', async <T>(request: string) => {
    const params = new URLSearchParams(request.split('?')[1]);
    assert.equal(params.get('incremental'), '1');
    assert.equal(params.get('revision'), 'r1');
    assert.equal(params.get('attendanceCoverage'), '2');
    assert.doesNotMatch(request, /delta=1/);
    return { ...compact, points: [], revision: 'r2', routeUnchanged: true,
      attendance: [{ id: 'new-checkout' }], kpis: { shiftSeconds: 3600 } } as T;
  }, current, base);
  assert.equal(result.points, base.points);
  assert.equal(result.attendance.length, 1);
  assert.equal(result.kpis.shiftSeconds, 3600);
  assert.equal(result.revision, 'r2');
});

test('raw delta merges late offline timestamps in capture order without discarding stored evidence', async () => {
  const base = await loadDailyHistory(url, 'test', response(page([point(1, 0), point(3, 4)], 'r1')), current);
  const result = await loadDailyHistory(url, 'test', async <T>(request: string) => {
    assert.match(request, /revision=r1&delta=1&pageSize=2000/);
    return page([point(2, 2)], 'r2', true, 3) as T;
  }, current, base);
  assert.equal(result.coverage?.returnedRawPoints, 3);
  assert.equal(result.kpis.totalPoints, 3);
  assert.ok(result.points.every((p, i, points) => i === 0 || Date.parse(points[i - 1].capturedAt) <= Date.parse(p.capturedAt)));
  assert.equal(base.kpis.totalPoints, 2, 'a refresh must not mutate previously displayed evidence');
  const unchanged = await loadDailyHistory(url, 'test', response(page([], 'r3', true, 3)), current, result);
  assert.equal(unchanged.points, result.points);
  assert.equal(unchanged.kpis.totalPoints, 3);
});

test('failed refresh retains a reusable base; retries cannot double-count or publish incomplete deltas', async () => {
  const base = await loadDailyHistory(url, 'test', response(page([point(1, 0)], 'r1')), current);
  await assert.rejects(loadDailyHistory(url, 'test', async () => { throw Error('offline'); }, current, base), /offline/);
  await assert.rejects(loadDailyHistory(url, 'test', response(page([point(1, 0)], 'r2', true, 2)), current, base), /repeats earlier/);
  await assert.rejects(loadDailyHistory(url, 'test', response(page([], 'r2', true, 2)), current, base), /incomplete/);
  const recovered = await loadDailyHistory(url, 'test', response(page([point(2, 1)], 'r2', true, 2)), current, base);
  assert.equal(recovered.kpis.totalPoints, 2);
});

test('expired or inconsistent revision restarts a full snapshot once', async () => {
  const base = await loadDailyHistory(url, 'test', response(page([point(1, 0)], 'r1')), current);
  for (const code of ['INVALID_HISTORY_CURSOR', 'HISTORY_CHANGED']) {
    let calls = 0;
    const result = await loadDailyHistory(url, 'test', async <T>(request: string) => {
      if (++calls === 1) throw Object.assign(Error('restart'), { code });
      assert.doesNotMatch(request, /revision=|delta=1/);
      return page([point(1, 0), point(2, 1)], 'fresh') as T;
    }, current, base);
    assert.equal(result.kpis.totalPoints, 2);
    assert.equal(calls, 2);
  }
});

test('revisions cannot be reused for a different workspace/date or an unmatched response', async () => {
  const base = await loadDailyHistory(url, 'test', response(page([point(1, 0)], 'r1')), current);
  for (const other of [url.replace('companyId=test', 'companyId=other'), url.replace('2026-12-01', '2026-11-30')]) {
    await loadDailyHistory(other, 'test', async <T>(request: string) => {
      assert.doesNotMatch(request, /revision=|delta=1/);
      return page([], 'other') as T;
    }, current, base);
  }
  await assert.rejects(loadDailyHistory(url, 'test', response({ date: '2026-12-01', points: [], attendance: [], kpis: {} as any,
    coverage: { complete: true, pointLimit: 0, returnedRawPoints: 0, reason: null }, routeUnchanged: true }), current), /no matching local/);
  await assert.rejects(loadDailyHistory(url, 'test', response(page([], 'r1', true)), current), /no matching base/);
});
