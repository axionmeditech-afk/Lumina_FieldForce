import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { transformSync } from 'esbuild';

function harness() {
  const source = readFileSync('app/_layout.tsx', 'utf8');
  const ast = ts.createSourceFile('layout.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (!effect && ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect') effect = node.arguments[0];
    ts.forEachChild(node, visit);
  };
  visit(ast); assert.ok(effect);
  const timers = new Map<number, () => void>(); let resume: (state: string) => void = () => {};
  let permissionDone!: () => void, statusDone!: () => void;
  const permissions = new Promise<void>(resolve => { permissionDone = resolve; });
  let reads = 0, flushes = 0, restores = 0;
  const module = { exports: undefined as any };
  runInNewContext(transformSync('module.exports = ' + effect.getText(ast), { loader: 'ts', format: 'cjs' }).code, {
    module, console, userId: 'A', user: { id: 'A' },
    requestMissingAppPermissions: () => permissions,
    AppState: { currentState: 'active', addEventListener: (_: string, fn: typeof resume) => { resume = fn; return { remove() {} }; } },
    setInterval: (fn: () => void, ms: number) => { timers.set(ms, fn); return ms; }, clearInterval: (ms: number) => timers.delete(ms),
    flushAttendanceQueue: async () => { flushes++; }, reconcileAttendanceGeofence: async () => {}, retryPendingAttendanceExit: async () => {},
    getAttendanceStatus: async () => { reads++; await new Promise<void>(resolve => { statusDone = resolve; }); return { active: null }; },
    restoreFieldTrackingForActiveAttendance: async () => { restores++; }, refreshLocalShiftReminders: async () => {},
  });
  return { run: () => module.exports(), permissionDone, statusDone: () => statusDone(), timers,
    resume: () => resume('active'), counts: () => ({ reads, flushes, restores }) };
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test('foreground and policy timers share one in-flight reconciliation instead of duplicate status/native work', async () => {
  const h = harness(); const dispose = h.run(); h.permissionDone(); await settle();
  h.timers.get(60000)!(); h.resume(); await settle();
  assert.deepEqual(h.counts(), { reads: 1, flushes: 1, restores: 0 });
  h.statusDone(); await settle();
  h.timers.get(60000)!(); await settle();
  h.timers.get(30000)!(); h.resume(); await settle();
  assert.deepEqual(h.counts(), { reads: 2, flushes: 1, restores: 1 });
  h.statusDone(); await settle(); dispose();
  assert.equal(h.counts().restores, 2);
});

test('old account effect cannot restore tracking after cleanup during permissions or status await', async () => {
  for (const stage of ['permissions', 'status']) {
    const h = harness(); const dispose = h.run();
    if (stage === 'status') { h.permissionDone(); await settle(); }
    dispose(); h.permissionDone(); if (stage === 'status') h.statusDone();
    await settle(); assert.equal(h.counts().restores, 0);
    if (stage === 'permissions') assert.equal(h.counts().flushes, 0);
    assert.equal(h.timers.size, 0);
  }
});
