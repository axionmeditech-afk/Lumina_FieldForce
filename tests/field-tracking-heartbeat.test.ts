import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { heartbeatRuntime, validCaptureTime } from '../lib/field-tracking/tracking/heartbeat-health';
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
  let user: string | null = '51', aliases = ['51', 'old-app'], failProof = false, switchDuringProof = false;
  let fixReads = 0;
  const sent: { owner: string; authenticated: string }[] = [];
  const states = new Map<string, string>();
  const adapters: Record<string, any> = {
    '@/lib/storage': { getCurrentUser: async () => user ? { id: user } : null },
    '../api': {
      getMyTrackingIdentity: async () => { if (failProof) throw Error('offline'); if (switchDuringProof) user = '52'; return { aliases }; },
      sendFieldTrackingHeartbeat: async (input: any, authenticated: string) => { assert.equal(authenticated, user); sent.push({ owner: input.employeeId, authenticated }); return { receivedAt: new Date().toISOString() }; },
    },
    '../config': { fieldTrackingConfig: { heartbeatIntervalMs: 45000, heartbeatRetryIntervalMs: 10000, trackingGapCriticalMs: 300000, routeAccuracyLimitM: 80 } },
    './filter': {}, './heartbeat-health': { heartbeatRuntime, validCaptureTime },
    './database': {
      getActiveSession: async () => ({ id: 'old-session', employeeId: 'old-app', companyId: 'office' }),
      getLastPoint: async () => { fixReads++; return { capturedAt: new Date().toISOString(), accuracy: 8, speed: 1 }; },
      countPendingForSession: async () => 1,
      getState: async (key: string) => states.get(key), setState: async (key: string, value: string) => { states.set(key, value); },
    },
  };
  const module = { exports: {} as any };
  runInNewContext(transformSync(readFileSync('lib/field-tracking/tracking/heartbeat.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
    { module, exports: module.exports, Date, Error, Promise, require: (name: string) => { if (!(name in adapters)) throw Error('Unexpected ' + name); return adapters[name]; } });
  return { run: () => module.exports.maybeSendFieldHeartbeat({ force: true }), sent, states, fixReads: () => fixReads,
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

test('logged-out, unrelated and in-flight account switches cannot send an old session heartbeat', async () => {
  for (const scenario of ['logout', 'unrelated', 'switch']) {
    const h = heartbeatHarness();
    if (scenario === 'logout') h.setUser(null);
    if (scenario === 'unrelated') h.setAliases(['51']);
    if (scenario === 'switch') h.switchDuringProof();
    await h.run(); assert.equal(h.sent.length, 0); assert.equal(h.fixReads(), 0);
  }
});
