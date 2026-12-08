import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { transformSync } from 'esbuild';

function harness(failure?: 'flush' | 'geofence', gate: 'restore' | 'flush' | 'none' = 'restore') {
  const source = readFileSync('app/_layout.tsx', 'utf8');
  const ast = ts.createSourceFile('layout.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (!effect && ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect') effect = node.arguments[0];
    ts.forEachChild(node, visit);
  };
  visit(ast); assert.ok(effect);
  const timers = new Map<number, () => void>(); let resume: (state: string) => void = () => {};
  let permissionDone!: () => void, workDone!: () => void;
  const permissions = new Promise<void>(resolve => { permissionDone = resolve; });
  let reads = 0, flushes = 0, restores = 0;
  const appState = { currentState: 'active', addEventListener: (_: string, fn: typeof resume) => { resume = fn; return { remove() {} }; } };
  const module = { exports: undefined as any };
  runInNewContext(transformSync('module.exports = ' + effect.getText(ast), { loader: 'ts', format: 'cjs' }).code, {
    module, console: {warn:()=>{}}, userId: 'A', user: { id: 'A' },
    requestMissingAppPermissions: () => permissions,
    AppState: appState,
    setInterval: (fn: () => void, ms: number) => { timers.set(ms, fn); return ms; }, clearInterval: (ms: number) => timers.delete(ms),
    flushAttendanceQueue: async () => { flushes++; if(failure==='flush')throw Error('offline');if(gate==='flush')await new Promise<void>(resolve=>{workDone=resolve;}); }, reconcileAttendanceGeofence: async () => {if(failure==='geofence')throw Error('offline');}, retryPendingAttendanceExit: async () => {},
    getAttendanceStatus: async () => { reads++;throw Error('status endpoint offline'); },
    restoreFieldTrackingForActiveAttendance: async (_user: unknown, active: unknown) => { assert.equal(active,undefined);restores++;if(gate==='restore')await new Promise<void>(resolve=>{workDone=resolve;}); }, refreshLocalShiftReminders: async () => {},
  });
  return { run: () => module.exports(), permissionDone, workDone: () => workDone(), timers, appState,
    resume: () => resume('active'), counts: () => ({ reads, flushes, restores }) };
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test('resume still reaches bound tracker recovery when attendance upload or geofence reconciliation fails', async () => {
  for(const failure of ['flush','geofence'] as const){
    const h=harness(failure,'none'), dispose=h.run();h.permissionDone();await settle();
    assert.equal(h.counts().restores,1);assert.equal(h.counts().reads,0);
    dispose();
  }
});

test('foreground and policy timers share one in-flight reconciliation instead of duplicate status/native work', async () => {
  const h = harness(); const dispose = h.run(); h.permissionDone(); await settle();
  h.timers.get(60000)!(); h.resume(); await settle();
  assert.deepEqual(h.counts(), { reads: 0, flushes: 1, restores: 1 });
  h.workDone(); await settle();
  h.timers.get(60000)!(); await settle();
  h.timers.get(30000)!(); h.resume(); await settle();
  assert.deepEqual(h.counts(), { reads: 0, flushes: 1, restores: 2 });
  h.workDone(); await settle(); dispose();
  assert.equal(h.counts().restores, 2);
});

test('old account effect cannot restore tracking after cleanup during permissions or queue await', async () => {
  for (const stage of ['permissions', 'flush']) {
    const h = harness(undefined,'flush'); const dispose = h.run();
    if (stage === 'flush') { h.permissionDone(); await settle(); }
    dispose(); h.permissionDone(); if (stage === 'flush') h.workDone();
    await settle(); assert.equal(h.counts().restores, 0);
    if (stage === 'permissions') assert.equal(h.counts().flushes, 0);
    assert.equal(h.timers.size, 0);
  }
});

test('backgrounding during a queued resume postpones native reconciliation until visible', async () => {
  const h=harness(undefined,'flush'),dispose=h.run();h.permissionDone();await settle();
  h.appState.currentState='background';h.workDone();await settle();
  assert.equal(h.counts().restores,0);
  h.appState.currentState='active';h.resume();await settle();h.workDone();await settle();
  assert.equal(h.counts().restores,1);dispose();
});
