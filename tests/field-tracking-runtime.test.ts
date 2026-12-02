import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { transformSync } from 'esbuild';

// Execute the actual native orchestration with explicit platform/storage
// adapters. No phone, SQLite file, credentials, or backend is used by this test.
function loadNativeModule(relative: string, adapters: Record<string, unknown>) {
  const filename = path.resolve(relative);
  const source = transformSync(readFileSync(filename, 'utf8'), { loader: 'ts', format: 'cjs' }).code;
  const module = { exports: {} as any };
  runInNewContext(source, {
    module, exports: module.exports, console, Date, Error, Promise,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => undefined,
    require: (name: string) => {
      if (!(name in adapters)) throw new Error('Unmocked native dependency: ' + name);
      return adapters[name];
    },
  }, { filename });
  return module.exports;
}

function syncHarness() {
  let user: string | null = 'B';
  let online = true;
  let failUpload = false;
  let ack = false;
  const work = { networkReads: 0, prunes: 0, stateWrites: 0 };
  const sent: string[] = [];
  const states = new Map<string, string>();
  const requestedScopes: (string | string[])[] = [];
  const queue = [
    { pointId: 'a1', sessionId: 'session-A', sequence: 1, capturedAt: '2026-12-01T01:00:00.000Z' },
    { pointId: 'b1', sessionId: 'session-B', sequence: 1, capturedAt: '2026-12-01T02:00:00.000Z' },
  ];
  const api = {
    getMyTrackingIdentity: async (_scope: string) => ({ aliases: user ? [user] : [] }),
    uploadFieldPoints: async (session: any, points: any[], authenticatedScope = session.employeeId) => {
      // The real transport uses getApiTokenForUser(session.employeeId).
      if (authenticatedScope !== user) throw new Error('tracking_account_changed');
      sent.push(session.employeeId);
      if (failUpload) throw new Error('server_outage');
      return { accepted: points.map((p) => ({ pointId: p.pointId })), rejected: [], committedAt: '2026-12-01T03:00:00.000Z' };
    },
    completeFieldSession: async (_id: string, _endedAt: string, scope: string) => assert.equal(scope, user),
  };
  const db = {
    getPendingOwners: async (): Promise<string[]> => [],
    getPendingBatch: async (_limit: number, scope: string | string[]) => {
      requestedScopes.push(scope);
      return queue.filter((point) => (Array.isArray(scope) ? scope : [scope]).some((owner) => point.sessionId === 'session-' + owner));
    },
    getSession: async (id: string) => ({ id, employeeId: id.slice(-1), companyId: 'shared-office' }),
    acknowledgePoints: async (ids: string[]) => {
      ack = true;
      for (let i = queue.length - 1; i >= 0; i -= 1) if (ids.includes(queue[i]!.pointId)) queue.splice(i, 1);
    },
    acknowledgeRejectedPoints: async () => undefined,
    getPendingSessionEnds: async (scope: string | string[]): Promise<{ sessionId: string; endedAt: string }[]> => { requestedScopes.push(scope); return []; },
    countPendingForSession: async () => 0,
    acknowledgeSessionEnd: async () => undefined,
    pruneSyncedHistory: async () => { work.prunes += 1; },
    getActiveSession: async () => ({ id: 'active' }),
    getState: async (key: string) => states.get(key) ?? null,
    setState: async (key: string, value: string) => { work.stateWrites += 1; states.set(key, value); },
  };
  const module = loadNativeModule('lib/field-tracking/tracking/sync.ts', {
    '@react-native-community/netinfo': { fetch: async () => { work.networkReads += 1; return { isConnected: online, isInternetReachable: online }; } },
    '@/lib/storage': { getCurrentUser: async () => user ? { id: user } : null, isCheckedIn: async () => true },
    '../config': { fieldTrackingConfig: { syncIntervalMs: 10000, maxBatchSize: 75, maxRoutePointsOnDevice: 20000 } },
    '../api': api, './database': db,
  });
  return { module, queue, sent, states, requestedScopes, api, db, work,
    setUser: (value: string | null) => { user = value; },
    setOnline: (value: boolean) => { online = value; },
    setFailUpload: (value: boolean) => { failUpload = value; },
    wasAcknowledged: () => ack };
}

test('background sync scopes every queue read to the current account and preserves another account offline points', async () => {
  const h = syncHarness();
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).uploaded, 1);
  assert.deepEqual(h.sent, ['B']);
  assert.ok(h.requestedScopes.every((scope) => scope === 'B'));
  assert.deepEqual(h.queue.map((point) => point.pointId), ['a1']);
  assert.equal(h.states.get('last_successful_upload_at'), '2026-12-01T03:00:00.000Z');
});

test('logged-out and stale-account requests do not read or acknowledge another account queue', async () => {
  const h = syncHarness();
  assert.equal((await h.module.syncFieldOutbox('A', true)).error, 'tracking_account_changed');
  h.setUser(null);
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).error, 'tracking_account_changed');
  assert.equal(h.requestedScopes.length, 0);
  assert.equal(h.wasAcknowledged(), false);
  assert.equal(h.queue.length, 2);
});

test('offline and failed upload retain original timestamps and retry only the signed-in account', async () => {
  const h = syncHarness();
  h.setOnline(false);
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).error, 'offline');
  h.setOnline(true);
  h.setFailUpload(true);
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).error, 'server_outage');
  assert.equal(h.wasAcknowledged(), false);
  assert.equal(h.queue[1]?.capturedAt, '2026-12-01T02:00:00.000Z');
  h.setFailUpload(false);
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).uploaded, 1);
  assert.deepEqual(h.queue.map((point) => point.pointId), ['a1']);
});

test('switching account between selecting a batch and creating its request preserves unacknowledged evidence', async () => {
  const h = syncHarness();
  const readSession = h.db.getSession;
  h.db.getSession = async (id: string) => { h.setUser('A'); return readSession(id); };
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).error, 'tracking_account_changed');
  assert.equal(h.wasAcknowledged(), false);
  assert.equal(h.queue.length, 2);
});

function trackerHarness(options: { precise?: boolean; background?: boolean; services?: boolean; registers?: boolean; nativeError?: boolean } = {}) {
  const states = new Map<string, string>();
  let registered = false;
  let completed = false;
  let nativeStarts = 0;
  let resumed = 0;
  let session: any = { id: 'session-A', employeeId: 'A', companyId: 'office', status: 'active' };
  let user: string | null = 'A';
  let proof: any = { aliases: ['A', 'legacy-A'], enabled: true,
    active: { id: 'checkin-A', userId: 'A', companyId: 'office', timestamp: '2026-12-02T03:00:00.000Z' } };
  states.set('tracking_attendance:session-A', 'checkin-A');
  let readProof = async () => proof;
  const heartbeat = { maybeSendFieldHeartbeat: async () => undefined as void };
  const location = {
    getForegroundPermissionsAsync: async () => ({ granted: true, android: { accuracy: options.precise === false ? 'coarse' : 'fine' } }),
    getBackgroundPermissionsAsync: async () => ({ granted: options.background !== false }),
    hasServicesEnabledAsync: async () => options.services !== false,
    hasStartedLocationUpdatesAsync: async () => registered,
    startLocationUpdatesAsync: async () => {
      nativeStarts += 1;
      if (options.nativeError) throw new Error('foreground_service_failed');
      registered = options.registers !== false;
    },
    stopLocationUpdatesAsync: async () => { registered = false; },
    Accuracy: { High: 4 }, ActivityType: { OtherNavigation: 4 },
  };
  const module = loadNativeModule('lib/field-tracking/tracking/tracker.ts', {
    'expo-crypto': { randomUUID: () => 'session-new' }, 'expo-location': location,
    'expo-task-manager': { isAvailableAsync: async () => true },
    'react-native': { AppState: { currentState: 'active' }, PermissionsAndroid: {}, Platform: { OS: 'android', Version: 32 } },
    '@/lib/location-service': {},
    '@/lib/storage': { getCurrentUser: async () => user ? { id: user } : null, isCheckedIn: async () => true },
    '../api': { getTrackingRestorationContext: () => readProof() },
    '@/lib/attendance-background': {
      suspendAttendanceWatchdogForFieldTracking: async () => undefined,
      resumeAttendanceWatchdogAfterFieldTracking: async () => { resumed += 1; },
    },
    '../config': { fieldTrackingConfig: { isExpoGo: false, locationTaskName: 'test-task' } },
    '../task-names': { LEGACY_FIELD_TRACKING_LOCATION_TASKS: [] },
    './capture': { waitForFieldCaptures: async () => undefined, persistFieldLocation: async () => undefined },
    './database': {
      getActiveSession: async () => session,
      createSession: async (value: any) => { session = value; },
      getState: async (key: string) => states.get(key) ?? null,
      setSessionCompanyIfMissing: async () => undefined,
      completeActiveSession: async () => { completed = true; session = null; },
      setState: async (key: string, value: string) => { states.set(key, value); },
    },
    './sync': { syncFieldOutbox: async () => ({ uploaded: 0 }) }, './heartbeat': heartbeat,
  });
  return { module, states, location, heartbeat, registered: () => registered, nativeStarts: () => nativeStarts, completed: () => completed, resumed: () => resumed,
    session: () => session, setSession: (value: any) => { session = value; },
    setUser: (id: string | null) => { user = id; }, proof,
    readProof: (read: () => Promise<any>) => { readProof = read; } };
}

test('restoration recovers historical attendance, rotates historical owner and binds the new segment without prompts', async () => {
  const h = trackerHarness();
  h.setSession({ ...h.session(), employeeId: 'legacy-A' });
  h.proof.active.userId = 'legacy-A';
  assert.equal(await h.module.reconcileFieldTracking('A'), true);
  assert.equal(h.completed(), true);
  assert.equal(h.session().employeeId, 'A');
  assert.equal(h.states.get('tracking_attendance:session-new'), 'checkin-A');
  assert.equal(h.nativeStarts(), 1);
  assert.equal(await h.module.reconcileFieldTracking('A'), true);
  assert.equal(h.nativeStarts(), 1, 'bound session is reused');
});

test('workspace or attendance changes rotate the old capture segment; an unrelated owner is never adopted', async () => {
  for (const change of ['workspace', 'attendance', 'unbound']) {
    const h = trackerHarness();
    if (change === 'workspace') h.proof.active.companyId = 'second';
    if (change === 'attendance') h.proof.active.id = 'next-checkin';
    if (change === 'unbound') h.states.delete('tracking_attendance:session-A');
    await h.module.reconcileFieldTracking('A');
    assert.equal(h.completed(), true);
    assert.equal(h.session().companyId, h.proof.active.companyId);
    assert.equal(h.states.get('tracking_attendance:session-new'), h.proof.active.id);
  }
  const h = trackerHarness(); h.setSession({ ...h.session(), employeeId: 'B' });
  await assert.rejects(h.module.reconcileFieldTracking('A'), /different account/);
  assert.equal(h.session().employeeId, 'B'); assert.equal(h.completed(), false);
});

test('server checkout or disabled policy stops capture even when the local attendance hint is stale', async () => {
  for (const change of ['checkout', 'disabled']) {
    const h = trackerHarness(); const hint = { ...h.proof.active };
    if (change === 'checkout') h.proof.active = null;
    else h.proof.enabled = false;
    assert.equal(await h.module.reconcileFieldTracking('A', hint), false);
    assert.equal(h.completed(), true); assert.equal(h.nativeStarts(), 0);
  }
});

test('server-confirmed checkout also stops an orphan native registration without a local active segment', async () => {
  const h = trackerHarness(); await h.module.restoreFieldTracker('A');
  h.setSession(null); h.proof.active = null;
  assert.equal(await h.module.reconcileFieldTracking('A'), false);
  assert.equal(h.registered(), false); assert.equal(h.states.get('tracker_state'), 'stopped');
});

test('policy-off heartbeat during fresh restoration cannot deadlock the lifecycle queue', { timeout: 2000 }, async () => {
  const h = trackerHarness(); h.setSession(null);
  let finished!: () => void; const stopped = new Promise<void>(resolve => { finished = resolve; });
  h.heartbeat.maybeSendFieldHeartbeat = async () => { await h.module.stopFieldTracking('A', false); finished(); };
  await assert.rejects(h.module.reconcileFieldTracking('A'), /changed/);
  await stopped; assert.equal(h.registered(), false); assert.equal(h.session(), null);
});

test('offline restore continues only the bound current-owner shift and retains unverifiable evidence', async () => {
  const h = trackerHarness(); h.states.set('tracking_policy:A', '1');
  h.readProof(async () => { throw Error('offline'); });
  await h.module.reconcileFieldTracking('A', h.proof.active);
  assert.equal(h.nativeStarts(), 1);
  h.setSession({ ...h.session(), employeeId: 'legacy-A' });
  await assert.rejects(h.module.reconcileFieldTracking('A', h.proof.active), /Connect to the server/);
  assert.equal(h.completed(), false);
});

test('opening the tracking screen offline reuses its verified shift binding, but explicit checkout never does', async () => {
  const h = trackerHarness(); await h.module.reconcileFieldTracking('A');
  h.readProof(async () => { throw Error('offline'); });
  assert.equal(await h.module.reconcileFieldTracking('A'), true);
  assert.equal(h.registered(), true); assert.equal(h.nativeStarts(), 1);
  await assert.rejects(h.module.reconcileFieldTracking('A', null), /Connect to the server/);
  assert.equal(h.registered(), false); assert.equal(h.completed(), false);
});

test('logout or checkout queued during identity verification cancels delayed restoration', async () => {
  for (const action of ['logout', 'checkout', 'switch']) {
    const h = trackerHarness(); let release!: () => void, entered!: () => void;
    const pending = new Promise<void>(resolve => { entered = resolve; });
    h.readProof(async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); return h.proof; });
    const restore = h.module.reconcileFieldTracking('A');
    const rejected = assert.rejects(restore, /changed/);
    await pending;
    const stop = action === 'logout' ? h.module.stopFieldTrackingForSignOut()
      : action === 'checkout' ? h.module.stopFieldTracking('A', false) : Promise.resolve(h.setUser('B'));
    release(); await Promise.all([rejected, stop]);
    assert.equal(h.nativeStarts(), 0);
  }
});

test('account switch during native registration stops the producer before returning a healthy restoration', async () => {
  const h = trackerHarness(); let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const nativeStart = h.location.startLocationUpdatesAsync;
  h.location.startLocationUpdatesAsync = async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); await nativeStart(); };
  const restoring = h.module.reconcileFieldTracking('A');
  const rejected = assert.rejects(restoring, /changed/);
  await started; h.setUser('B'); release(); await rejected;
  assert.equal(h.registered(), false);
});

test('logout during permission inspection prevents a stale native start', async () => {
  const h = trackerHarness(); let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  h.location.hasServicesEnabledAsync = async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); return true; };
  const restoring = h.module.reconcileFieldTracking('A'); const rejected = assert.rejects(restoring, /changed/);
  await waiting; const logout = h.module.stopFieldTrackingForSignOut(); release();
  await Promise.all([rejected, logout]); assert.equal(h.nativeStarts(), 0); assert.equal(h.registered(), false);
});

test('restoration rejects malformed proof and denied permissions without requesting permission or losing evidence', async () => {
  for (const options of [{ precise: false }, { background: false }, { services: false }, { nativeError: true }]) {
    const h = trackerHarness(options);
    await assert.rejects(h.module.reconcileFieldTracking('A'));
    assert.equal(h.states.get('tracker_state'), 'degraded'); assert.equal(h.completed(), false);
  }
  const h = trackerHarness(); h.proof.aliases = ['B'];
  await assert.rejects(h.module.reconcileFieldTracking('A'), /could not be verified/);
  assert.equal(h.nativeStarts(), 0); assert.equal(h.completed(), false);
});

test('checkout stops a historical producer even if identity verification is offline, retaining its queue', async () => {
  const h = trackerHarness(); await h.module.restoreFieldTracker('A');
  h.setSession({ ...h.session(), employeeId: 'legacy-A' });
  h.readProof(async () => { throw Error('offline'); });
  await assert.rejects(h.module.stopFieldTracking('A'), /offline/);
  assert.equal(h.registered(), false); assert.equal(h.completed(), false);
});

for (const [name, option, message] of [
  ['approximate permission', { precise: false }, /precise location/],
  ['background permission denied', { background: false }, /background location/],
  ['GPS disabled', { services: false }, /Turn on device location/],
] as const) {
  test('restore rejects ' + name + ' so the retry UI cannot clear the interruption', async () => {
    const h = trackerHarness(option);
    await assert.rejects(h.module.restoreFieldTracker('A'), message);
    assert.equal(h.states.get('tracker_state'), 'degraded');
    assert.equal(h.nativeStarts(), 0);
    assert.equal(h.completed(), false);
  });
}

test('restore confirms native registration and preserves saved attendance session on startup failure', async () => {
  for (const options of [{ registers: false }, { nativeError: true }]) {
    const h = trackerHarness(options);
    await assert.rejects(h.module.startFieldTracking('A', 'office'), /register|foreground_service_failed/);
    assert.equal(h.states.get('tracker_state'), 'degraded');
    assert.equal(h.completed(), false);
    assert.equal(h.resumed(), 1);
  }
  const h = trackerHarness();
  await h.module.restoreFieldTracker('A');
  assert.equal(h.nativeStarts(), 1);
  assert.equal(h.states.get('tracker_state'), 'tracking');
  assert.equal(h.states.get('last_tracker_error'), '');
});

test('sign-out stops local capture without final GPS or attendance/network writes', async () => {
  const h = trackerHarness();
  await h.module.restoreFieldTracker('A');
  await h.module.stopFieldTrackingForSignOut();
  assert.equal(h.completed(), true);
  assert.equal(h.states.get('tracker_state'), 'stopped');
});

test('empty account queue does no network probe, history pruning or health writes', async () => {
  const h = syncHarness();
  h.queue.splice(0);
  h.states.set('last_tracker_error', 'native stopped');
  for (let i = 0; i < 360; i++) await h.module.syncFieldOutbox('B', true);
  assert.deepEqual(h.work, { networkReads: 0, prunes: 0, stateWrites: 0 });
  assert.equal(h.states.get('last_tracker_error'), 'native stopped');
});

test('server acknowledgement cannot mark a different account point synced', async () => {
  const h = syncHarness();
  h.api.uploadFieldPoints = async () => ({ accepted: [{ pointId: 'a1' }], rejected: [], committedAt: '2026-12-01T03:00:00.000Z' });
  assert.equal((await h.module.syncFieldOutbox('B', true)).error, 'invalid_server_acknowledgement');
  assert.equal(h.wasAcknowledged(), false);
  assert.equal(h.queue.length, 2);
});

function backgroundHarness(failTimestamp?: number) {
  let handler: ((input: any) => Promise<void>) | undefined;
  const states = new Map<string, string>();
  const captured: number[] = [];
  let uploads = 0;
  let heartbeats = 0;
  loadNativeModule('lib/field-tracking/background-task.ts', {
    'expo-location': {},
    'expo-task-manager': { isTaskDefined: () => false, defineTask: (_name: string, task: typeof handler) => { handler = task; } },
    '@/lib/attendance-background': { processAttendanceLocationBatch: async () => undefined },
    './config': { fieldTrackingConfig: { locationTaskName: 'test' } },
    './tracking/capture': { persistFieldLocation: async (fix: any, source: string) => {
      assert.equal(source, 'background');
      if (fix.timestamp === failTimestamp) throw new Error('sqlite_write_failed');
      captured.push(fix.timestamp);
      return { routeEligible: fix.good, rejectionReason: fix.good ? null : 'weak_accuracy' };
    } },
    './tracking/database': { setState: async (key: string, value: string) => { states.set(key, value); } },
    './tracking/sync': { syncFieldOutbox: async () => { uploads++; } },
    './tracking/heartbeat': { maybeSendFieldHeartbeat: async () => { heartbeats++; } },
  });
  return { run: (locations: any[]) => handler!({ data: { locations } }), states, captured,
    uploads: () => uploads, heartbeats: () => heartbeats };
}
test('mixed native batch preserves a write failure while uploading successfully stored points', async () => {
  const h = backgroundHarness(2);
  await h.run([{ timestamp: 1, good: true }, { timestamp: 2, good: true }, { timestamp: 3, good: true }]);
  assert.deepEqual(h.captured, [1, 3]);
  assert.equal(h.states.get('last_tracker_error'), 'sqlite_write_failed');
  assert.equal(h.states.get('tracker_state'), 'degraded');
  assert.equal(h.uploads(), 1);
  assert.equal(h.heartbeats(), 1);
  await h.run([{ timestamp: 4, good: true }]);
  assert.equal(h.states.get('last_tracker_error'), '');
  assert.equal(h.states.get('tracker_state'), 'tracking');
});
test('poor-accuracy native batch remains degraded even when diagnostic points are stored', async () => {
  const h = backgroundHarness();
  await h.run([{ timestamp: 1, good: false }]);
  assert.equal(h.states.get('tracker_state'), 'degraded');
  assert.equal(h.uploads(), 1);
});
test('an empty point queue still sends pending session completion', async () => {
  const h = syncHarness();
  h.queue.splice(0);
  const ended: string[] = [];
  h.db.getPendingSessionEnds = async () => [{ sessionId: 'session-B', endedAt: '2026-12-01T03:00:00Z' }] as any;
  h.api.completeFieldSession = async (id: string) => { ended.push(id); };
  assert.equal((await h.module.syncFieldOutbox('B', true)).error, null);
  assert.deepEqual(ended, ['session-B']);
});

test('sign-out waits for a pending native start and leaves no registered tracker', async () => {
  const h = trackerHarness();
  let started!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const nativeStart = h.location.startLocationUpdatesAsync;
  h.location.startLocationUpdatesAsync = async () => { started(); await gate; await nativeStart(); };
  const restoring = h.module.restoreFieldTracker('A');
  await ready;
  const stopping = h.module.stopFieldTrackingForSignOut();
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();
  await Promise.all([restoring, stopping]);
  assert.equal(h.registered(), false);
  assert.equal(h.states.get('tracker_state'), 'stopped');
});

test('historical queue recovery uses verified aliases with the current token and retains unrelated accounts', async () => {
  const h = syncHarness(); h.queue.splice(1, 1);
  h.queue.push({ pointId: 'c1', sessionId: 'session-C', sequence: 1, capturedAt: '2026-11-30T01:00:00.000Z' });
  h.db.getPendingOwners = async () => ['A', 'C'];
  h.api.getMyTrackingIdentity = async (scope) => { assert.equal(scope, 'B'); return { aliases: ['A', 'B'] }; };
  const original = { ...h.queue[0] };
  const send = h.api.uploadFieldPoints;
  h.api.uploadFieldPoints = async (session, points, scope) => { assert.equal(scope, 'B'); assert.deepEqual(points[0], original); return send(session, points, scope); };
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).uploaded, 1);
  assert.deepEqual(h.sent, ['A']); assert.deepEqual(h.queue.map((point) => point.pointId), ['c1']);
});

test('identity failure and account switch during proof retain historical points without sending', async () => {
  const h = syncHarness(); h.queue.splice(1, 1);
  h.db.getPendingOwners = async () => ['A'];
  h.api.getMyTrackingIdentity = async () => { throw Error('identity_offline'); };
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).error, 'identity_offline');
  assert.equal(h.queue.length, 1);
  h.api.getMyTrackingIdentity = async () => { h.setUser('C'); return { aliases: ['B', 'A'] }; };
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).error, 'tracking_account_changed');
  assert.equal(h.queue.length, 1); assert.equal(h.sent.length, 0);
});

test('historical upload outage retries original IDs and does not acknowledge before success', async () => {
  const h = syncHarness(); h.queue.splice(1, 1);
  h.db.getPendingOwners = async () => ['A'];
  h.api.getMyTrackingIdentity = async () => ({ aliases: ['B', 'A'] });
  h.setFailUpload(true);
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).error, 'server_outage');
  assert.equal(h.queue[0].pointId, 'a1'); assert.equal(h.wasAcknowledged(), false);
  h.setFailUpload(false);
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).uploaded, 1);
  assert.equal(h.queue.length, 0);
});

test('historical session completion waits for point acknowledgement and retries its own failed end', async () => {
  const h = syncHarness(); h.queue.splice(1, 1);
  h.db.getPendingOwners = async () => ['A'];
  h.api.getMyTrackingIdentity = async () => ({ aliases: ['B', 'A'] });
  h.db.getPendingSessionEnds = async (scope) => Array.isArray(scope) ? [{ sessionId: 'session-A', endedAt: '2026-12-01T09:00:00Z' }] : [];
  let endsAcknowledged = 0, failEnd = true;
  h.db.acknowledgeSessionEnd = async () => { endsAcknowledged++; };
  h.api.completeFieldSession = async (id, endedAt, scope) => {
    assert.equal(id, 'session-A'); assert.equal(scope, 'B'); assert.equal(endedAt, '2026-12-01T09:00:00Z');
    assert.equal(h.queue.length, 0); if (failEnd) throw Error('completion_offline');
  };
  const first = await h.module.syncFieldOutbox(undefined, true);
  assert.equal(first.uploaded, 1); assert.equal(first.error, 'completion_offline'); assert.equal(endsAcknowledged, 0);
  failEnd = false;
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).error, null);
  assert.equal(endsAcknowledged, 1);
});
