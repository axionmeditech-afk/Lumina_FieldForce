import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { heartbeatRuntime, validCaptureTime } from '../lib/field-tracking/tracking/heartbeat-health';
import { classifyLocation } from '../lib/field-tracking/tracking/filter';
const now = Date.parse('2026-12-01T12:00:00Z');
const healthy = { capturedAt: new Date(now).toISOString(), accuracy: 10, speed: 2, rejectionReason: null,
  trackerError: null, previousState: 'tracking', now, maxAgeMs: 300000, accuracyLimitM: 80 };

test('heartbeat distinguishes movement, stationary evidence and missing callbacks', () => {
  assert.equal(heartbeatRuntime(healthy), 'tracking');
  assert.equal(heartbeatRuntime({ ...healthy, speed: 0 }), 'stationary');
  assert.equal(heartbeatRuntime({ ...healthy, rejectionReason: 'stationary_noise' }), 'stationary');
  assert.equal(heartbeatRuntime({ ...healthy, capturedAt: new Date(now - 300001).toISOString() }), 'gps_degraded');
  assert.equal(heartbeatRuntime({ ...healthy, capturedAt: null }), 'gps_degraded');
});
test('rejected fixes and storage/permission errors cannot report healthy tracking', () => {
  for (const rejectionReason of ['mock_location', 'weak_accuracy', 'impossible_jump', 'out_of_order_timestamp']) {
    assert.equal(heartbeatRuntime({ ...healthy, rejectionReason }), 'gps_degraded');
  }
  for (const accuracy of [0, -1, NaN, Infinity, 81]) assert.equal(heartbeatRuntime({ ...healthy, accuracy }), 'gps_degraded');
  assert.equal(heartbeatRuntime({ ...healthy, trackerError: 'write_failed' }), 'gps_degraded');
  assert.equal(heartbeatRuntime({ ...healthy, trackerError: 'permission denied', previousState: 'permission_blocked' }), 'permission_blocked');
});
test('invalid timestamps never become a fabricated fresh heartbeat fix', () => {
  for (const value of [NaN, Infinity, 0, -1, now + 300001]) assert.equal(validCaptureTime(value, now), null);
  assert.equal(validCaptureTime(now - 3600000, now), new Date(now - 3600000).toISOString());
});

function heartbeatHarness() {
  let observation: Promise<void> = Promise.resolve();
  let user: string | null = '51', aliases = ['51', 'old-app'], failProof = false, switchDuringProof = false;
  let fixReads = 0;
  const sent: { owner: string; authenticated: string }[] = [];
  const states = new Map<string, string>();
  const payloads: any[] = [];
  const adapters: Record<string, any> = {
    './diagnostic-recorder': { recordDiagnosticObservation: () => observation },
    '@/lib/storage': { getCurrentUser: async () => user ? { id: user } : null },
    '../api': {
      getMyTrackingIdentity: async () => { if (failProof) throw Error('offline'); if (switchDuringProof) user = '52'; return { aliases }; },
      sendFieldTrackingHeartbeat: async (input: any, authenticated: string) => { assert.equal(authenticated, user); payloads.push(input); sent.push({ owner: input.employeeId, authenticated }); return { receivedAt: new Date().toISOString() }; },
    },
    '../config': { fieldTrackingConfig: { heartbeatIntervalMs: 45000, heartbeatRetryIntervalMs: 10000, trackingGapCriticalMs: 300000, routeAccuracyLimitM: 80 } },
    './filter': { classifyLocation }, './heartbeat-health': { heartbeatRuntime, validCaptureTime },
    './database': {
      setActiveSessionStates:async(_id:string,values:Record<string,string>)=>{for(const [key,value] of Object.entries(values))states.set(key,value);return true;},
      getActiveSession: async () => ({ id: 'old-session', employeeId: 'old-app', companyId: 'office' }),
      getLastPoint: async () => { fixReads++; return { capturedAt: new Date().toISOString(), accuracy: 8, speed: 1 }; },
      countPendingForSession: async () => 1,
      getState: async (key: string) => states.get(key), setState: async (key: string, value: string) => { states.set(key, value); },
    },
  };
  const module = { exports: {} as any };
  runInNewContext(transformSync(readFileSync('lib/field-tracking/tracking/heartbeat.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
    { module, exports: module.exports, Date, Error, Promise, require: (name: string) => { if (!(name in adapters)) throw Error('Unexpected ' + name); return adapters[name]; } });
  return { run: (input: any = {}) => module.exports.maybeSendFieldHeartbeat({ ...input, force: true }), sent, payloads, states, fixReads: () => fixReads,
    observation: (pending: Promise<void>) => { observation = pending; },
    setUser: (value: string | null) => { user = value; }, setAliases: (value: string[]) => { aliases = value; },
    failProof: () => { failProof = true; }, recover: () => { failProof = false; }, switchDuringProof: () => { switchDuringProof = true; } };
}

test('historical heartbeat verifies ownership before reading fix metadata and uses current token scope', async () => {
  const h = heartbeatHarness(); h.failProof(); await h.run();
  assert.equal(h.fixReads(), 0); assert.equal(h.sent.length, 0);
  assert.equal(h.states.get('last_heartbeat_error'), 'tracking_identity_unverified');
  h.recover(); await h.run();
  assert.deepEqual(h.sent, [{ owner: 'old-app', authenticated: '51' }]);
  assert.equal(h.states.get('last_heartbeat_error'), '');
});

test('heartbeat preserves the committed fix rejection instead of reclassifying a jump without its anchor', async () => {
  const timestamp = Date.now();
  for (const rejectionReason of ['impossible_jump', 'out_of_order_timestamp']) {
    const h = heartbeatHarness();
    await h.run({ sessionId: 'old-session', locations: [{ timestamp, coords: { latitude: 23, longitude: 72, accuracy: 8, speed: 2 } }],
      capturedPoint: { sessionId: 'old-session', capturedAt: new Date(timestamp).toISOString(), accuracy: 8, speed: 2, rejectionReason, routeEligible: false } });
    assert.equal(h.payloads[0].runtimeState, 'gps_degraded');
  }
});

test('late callback heartbeat cannot attach old-session evidence to the active shift', async () => {
  const h = heartbeatHarness();
  await h.run({ sessionId: 'previous-session', capturedPoint: { sessionId: 'previous-session', capturedAt: new Date().toISOString(), accuracy: 8 } });
  assert.equal(h.sent.length, 0);
  assert.equal(h.states.size, 0);
});

test('matching usable and stationary fixes still report health; an older rejection cannot poison a newer callback', async () => {
  const timestamp = Date.now();
  for (const rejectionReason of [null, 'stationary_noise', 'impossible_jump']) {
    const h = heartbeatHarness();
    await h.run({ sessionId: 'old-session', locations: [{ timestamp, coords: { latitude: 23, longitude: 72, accuracy: 8, speed: 2 } }],
      capturedPoint: { sessionId: 'old-session', capturedAt: new Date(timestamp - (rejectionReason === 'impossible_jump' ? 1000 : 0)).toISOString(), accuracy: 8, speed: 2, rejectionReason } });
    assert.equal(h.payloads[0].runtimeState, rejectionReason === 'stationary_noise' ? 'stationary' : 'tracking');
  }
});

test('logged-out, unrelated and in-flight account switches cannot send an old session heartbeat', async () => {
  for (const scenario of ['logout', 'unrelated', 'switch']) {
    const h = heartbeatHarness();
    if (scenario === 'logout') h.setUser(null);
    if (scenario === 'unrelated') h.setAliases(['51']);
    if (scenario === 'switch') h.switchDuringProof();
    await h.run(); assert.equal(h.sent.length, 0); assert.equal(h.fixReads(), 0);
  }
});

test('heartbeat sends without waiting on diagnostic probes but task completion awaits the local observation even when it fails', async () => {
  const h = heartbeatHarness(); let reject!: (error: Error)=>void, finished = false;
  h.observation(new Promise<void>((_resolve, fail) => { reject = fail; }));
  const pending = h.run().then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.sent.length, 1); assert.equal(finished, false);
  reject(Error('optional diagnostic storage failed'));
  await pending; assert.equal(finished, true); assert.equal(h.states.get('last_heartbeat_error'), '');
});
