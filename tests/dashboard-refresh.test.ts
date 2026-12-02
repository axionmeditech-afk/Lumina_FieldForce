import assert from 'node:assert/strict';
import test from 'node:test';
import { createDashboardRefreshGate, createDashboardRosterCache } from '../lib/dashboard-refresh';

test('switching dashboard user/workspace can fetch immediately and refuses late success/error/finalizers', () => {
  const gate = createDashboardRefreshGate(); gate.select('employee-A:office');
  const cacheHydration = gate.capture(); const old = gate.begin(false, 20000, 12000)!;
  gate.select('employee-B:other'); const current = gate.begin(false, 20001, 12000)!;
  assert.ok(current); assert.equal(gate.current(old), false); assert.equal(cacheHydration(), false);
  gate.finish(old); assert.equal(gate.current(current), true);
  assert.equal(gate.begin(true, 20002, 12000), null);
  gate.invalidate(); assert.equal(gate.current(current), false);
});
test('supervisor polling reuses roster until expiry; manual refresh and scope changes fetch server truth', async () => {
  const cache = createDashboardRosterCache<string[]>(300000); let calls = 0;
  const load = async () => { calls++; return ['worker']; };
  for (let i = 0; i < 7; i++) await cache.read('admin:office', false, load, i * 45000);
  assert.equal(calls, 1, 'seven 45-second refreshes previously fetched seven rosters');
  await cache.read('admin:office', false, load, 315000); assert.equal(calls, 2);
  await cache.read('admin:office', true, load, 315001); assert.equal(calls, 3);
  await cache.read('other:office', false, load, 315002); assert.equal(calls, 4);
});
test('failed roster refresh retains prior data only until expiry, and logout clears in-flight cache publication', async () => {
  const cache = createDashboardRosterCache<string[]>(300000);
  await cache.read('scope', false, async () => ['old'], 0);
  await assert.rejects(cache.read('scope', true, async () => { throw Error('offline'); }, 1), /offline/);
  let finish!: (rows: string[]) => void;
  const late = cache.read('scope', true, () => new Promise((resolve) => { finish = resolve; }), 2);
  cache.clear(); finish(['late']); await late;
  assert.deepEqual(await cache.read('scope', false, async () => ['new'], 3), ['new']);
});
