import { FieldRequestError, restorationFailure } from '../lib/field-tracking/request-error';
import * as uploadDiagnostics from '../lib/field-tracking/tracking/upload-diagnostics';
import { decideNativeRecovery } from '../lib/field-tracking/tracking/native-recovery';
import { readCaptureDiagnostics } from '../lib/field-tracking/tracking/capture-diagnostics';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { transformSync } from 'esbuild';

// Execute the actual native orchestration with explicit platform/storage
// adapters. No phone, SQLite file, credentials, or backend is used by this test.
type RuntimeClock = Pick<DateConstructor, 'now' | 'parse' | 'UTC'> & { new(): Date };

function loadNativeModule(relative: string, adapters: Record<string, unknown>, clock: RuntimeClock = Date) {
  const filename = path.resolve(relative);
  const source = transformSync(readFileSync(filename, 'utf8'), { loader: 'ts', format: 'cjs' }).code;
  const module = { exports: {} as any };
  runInNewContext(source, {
    module, exports: module.exports, console, Date: clock, Error, Promise, process: { env: {} },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => undefined,
    require: (name: string) => {
      // Optional diagnostic persistence/delivery has its own SQLite integration suite.
      if (name === './diagnostic-recorder') return { recordDiagnosticObservation: async () => undefined };
      if (name === './diagnostic-sync') return { syncFieldDiagnosticOutbox: async () => undefined };
      if (name === './native-recovery') return { decideNativeRecovery };
      if (!(name in adapters)) throw new Error('Unmocked native dependency: ' + name);
      return adapters[name];
    },
  }, { filename });
  return module.exports;
}

function syncHarness(clock: RuntimeClock = Date) {
  let user: string | null = 'B';
  let online = true;
  let failUpload = false;
  let ack = false;
  const work = { networkReads: 0, prunes: 0, stateWrites: 0 };
  const sent: string[] = [];
  const states = new Map<string, string>();
  const uploadHistory = new Map<string,string>();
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
    acknowledgeUploadBatch: async (sessionId:string,accepted:string[],rejected:{pointId:string;reason:string}[],committedAt:string) => {
      const acceptedCount=queue.filter(point=>point.sessionId===sessionId&&accepted.includes(point.pointId)).length;
      const rejectedCount=queue.filter(point=>point.sessionId===sessionId&&rejected.some(item=>item.pointId===point.pointId)).length;
      await db.acknowledgePoints([...accepted,...rejected.map(item=>item.pointId)]);
      await db.recordSessionUploadDiagnostic(sessionId,sessionId.slice(-1),{kind:'acknowledged',at:new Date().toISOString(),committedAt,accepted:acceptedCount,rejected:rejectedCount}).catch(()=>undefined);
      return {accepted:acceptedCount,rejected:rejectedCount};
    },
    recordSessionUploadDiagnostic:async(sessionId:string,owner:string,event:uploadDiagnostics.UploadDiagnosticEvent)=>{
      assert.equal(sessionId,'session-'+owner);
      uploadHistory.set(sessionId,JSON.stringify(uploadDiagnostics.recordUploadDiagnostic(uploadHistory.get(sessionId)||null,sessionId,event)));
    },
    getPendingSessionEnds: async (scope: string | string[]): Promise<{ sessionId: string; endedAt: string }[]> => { requestedScopes.push(scope); return []; },
    countPendingForSession: async () => 0,
    acknowledgeSessionEnd: async () => undefined,
    pruneSyncedHistory: async () => { work.prunes += 1; },
    getActiveSession: async () => ({ id: 'session-B' }),
    setActiveSessionStates: async (id: string, values: Record<string,string>) => {
      if ((await db.getActiveSession())?.id !== id) return false;
      for (const [key,value] of Object.entries(values)) await db.setState(key,value);
      return true;
    },
    getState: async (key: string) => states.get(key) ?? null,
    setState: async (key: string, value: string) => { work.stateWrites += 1; states.set(key, value); },
  };
  const module = loadNativeModule('lib/field-tracking/tracking/sync.ts', {
    '@react-native-community/netinfo': { fetch: async () => { work.networkReads += 1; return { isConnected: online, isInternetReachable: online }; } },
    '@/lib/storage': { getCurrentUser: async () => user ? { id: user } : null, isCheckedIn: async () => true },
    '../config': { fieldTrackingConfig: { syncIntervalMs: 10000, maxBatchSize: 75, maxRoutePointsOnDevice: 20000 } },
    '../api': api, './database': db, './upload-diagnostics':uploadDiagnostics,
  }, clock);
  return { module, queue, sent, states, requestedScopes, api, db, work, uploadHistory,
    setUser: (value: string | null) => { user = value; },
    setOnline: (value: boolean) => { online = value; },
    setFailUpload: (value: boolean) => { failUpload = value; },
    wasAcknowledged: () => ack };
}

test('tracking runtime detection follows the Expo Go native marker rather than ambiguous executionEnvironment', () => {
  for (const expoGo of [true, false]) {
    const config = loadNativeModule('lib/field-tracking/config.ts', {
      expo: { isRunningInExpoGo: () => expoGo },
      'expo-constants': { default: { executionEnvironment: 'bare' }, ExecutionEnvironment: { StoreClient: 'storeClient' } },
      './task-names': { FIELD_TRACKING_LOCATION_TASK: 'fixture-task' },
      './sampling-policy': { fieldTrackingSamplingPolicy: {} },
    });
    assert.equal(config.fieldTrackingConfig.isExpoGo, expoGo);
  }
});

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

test('late outbox success or failure cannot change replacement account or shift health', async () => {
  for (const changeAccount of [false,true]) for (const failure of [false,true]) {
    const h=syncHarness();
    const original=h.api.uploadFieldPoints;
    h.api.uploadFieldPoints=async(...args:Parameters<typeof original>)=>{
      const result=await original(...args);
      if(changeAccount)h.setUser('C');
      h.db.getActiveSession=async()=>({id:'replacement'});
      h.states.set('tracker_state','tracking');
      h.states.set('tracking_runtime_state','tracking');
      h.states.set('last_sync_error','new-session-error');
      if(failure)throw Error('old-upload-failed');
      return result;
    };
    await h.module.syncFieldOutbox('B',true);
    assert.equal(h.states.get('tracking_runtime_state'),'tracking');
    assert.equal(h.states.get('tracker_state'),'tracking');
    assert.equal(h.states.get('last_sync_error'),'new-session-error');
    assert.equal(h.queue.some(p=>p.pointId==='b1'),failure,'only validated committed acknowledgements may drain old points');
  }
});

test('outbox error reporting remains handled when local diagnostic storage also fails',async()=>{
  const h=syncHarness();h.setFailUpload(true);
  h.db.setState=async()=>{throw Error('diagnostic storage unavailable');};
  const result=await h.module.syncFieldOutbox('B',true);
  assert.ok(result.error);assert.equal(h.queue.length,2);
});

test('current-shift upload failure stays visible and success clears only its error, not native capture health',async()=>{
  const h=syncHarness();h.setFailUpload(true);
  await h.module.syncFieldOutbox('B',true);
  assert.equal(h.states.get('last_sync_error'),'server_outage');
  assert.equal(h.states.get('tracking_runtime_state'),'sync_blocked');
  h.states.set('tracker_state','degraded');h.setFailUpload(false);
  await h.module.syncFieldOutbox('B',true);
  assert.equal(h.states.get('last_sync_error'),'');assert.equal(h.states.get('tracker_state'),'degraded');
});

test('correcting the device clock backward does not freeze queued uploads behind a future attempt',async()=>{
  let now=Date.now();class Clock extends Date {static now(){return now;}}
  const h=syncHarness(Clock);await h.module.syncFieldOutbox();
  h.queue.push({pointId:'b2',sessionId:'session-B',sequence:2,capturedAt:'2026-12-01T02:00:05.000Z'});
  assert.equal((await h.module.syncFieldOutbox()).uploaded,0);
  now-=3600000;
  assert.equal((await h.module.syncFieldOutbox()).uploaded,1);
  assert.deepEqual(h.queue.map(p=>p.pointId),['a1']);
});

test('persisted heartbeat attempts from a future clock do not suppress recovery reporting',async()=>{
  let now=Date.now(),sent=0;class Clock extends Date {static now(){return now;}}
  const states=new Map<string,string>([['last_heartbeat_attempt_at',new Date(now+3600000).toISOString()]]);
  const module=loadNativeModule('lib/field-tracking/tracking/heartbeat.ts',{
    '@/lib/storage':{getCurrentUser:async()=>({id:'A'})},
    '../api':{sendFieldTrackingHeartbeat:async()=>{sent++;return {receivedAt:new Date(now).toISOString()};}},
    '../config':{fieldTrackingConfig:{heartbeatIntervalMs:45000,heartbeatRetryIntervalMs:15000,trackingGapCriticalMs:300000,routeAccuracyLimitM:80}},
    './filter':{classifyLocation:()=>({rejectionReason:null})},
    './heartbeat-health':{heartbeatRuntime:()=> 'stationary',validCaptureTime:()=>null},
    './database':{getActiveSession:async()=>({id:'session',employeeId:'A',companyId:'office'}),countPendingForSession:async()=>0,
      setActiveSessionStates:async(_id:string,values:Record<string,string>)=>{for(const [key,value] of Object.entries(values))states.set(key,value);return true;},
      getLastPoint:async()=>({accuracy:10,speed:0,capturedAt:new Date(now).toISOString()}),
      getState:async(key:string)=>states.get(key)||null,setState:async(key:string,value:string)=>{states.set(key,value);}},
  },Clock);
  await module.maybeSendFieldHeartbeat();assert.equal(sent,1);
  await module.maybeSendFieldHeartbeat();assert.equal(sent,1);
  now+=46000;await module.maybeSendFieldHeartbeat();assert.equal(sent,2);
});

test('late heartbeat success, rejection or policy-off cannot overwrite or stop a newer session',async()=>{
  for(const outcome of ['success','error','disabled']){
    let sessionId='old', release!:()=>void, entered!:()=>void;
    const ready=new Promise<void>(resolve=>{entered=resolve;}), gate=new Promise<void>(resolve=>{release=resolve;});
    const states=new Map<string,string>();
    const module=loadNativeModule('lib/field-tracking/tracking/heartbeat.ts',{
      '@/lib/storage':{getCurrentUser:async()=>({id:'A'})},
      '../api':{sendFieldTrackingHeartbeat:async()=>{entered();await gate;if(outcome==='error')throw Error('old request failed');return {receivedAt:new Date().toISOString(),trackingEnabled:outcome!=='disabled'};}},
      '../config':{fieldTrackingConfig:{heartbeatIntervalMs:45000,heartbeatRetryIntervalMs:15000,trackingGapCriticalMs:300000,routeAccuracyLimitM:80}},
      './filter':{classifyLocation:()=>({rejectionReason:null})},'./heartbeat-health':{heartbeatRuntime:()=> 'stationary',validCaptureTime:()=>null},
      './database':{getActiveSession:async()=>({id:sessionId,employeeId:'A',companyId:'office'}),countPendingForSession:async()=>0,
        setActiveSessionStates:async(id:string,values:Record<string,string>)=>{if(id!==sessionId)return false;for(const [key,value] of Object.entries(values))states.set(key,value);return true;},
        getLastPoint:async()=>({accuracy:10,speed:0,capturedAt:new Date().toISOString()}),getState:async(key:string)=>states.get(key)||null,
        setState:async(key:string,value:string)=>{states.set(key,value);}},
    });
    const sending=module.maybeSendFieldHeartbeat();await ready;
    sessionId='new';states.set('tracking_runtime_state','new-shift');release();await sending;
    assert.equal(states.get('tracking_runtime_state'),'new-shift');assert.equal(states.get('last_heartbeat_receipt'),undefined);
    assert.equal(states.get('tracking_policy:A'),undefined);assert.equal(states.get('last_heartbeat_error'),undefined);
  }
});

test('switching account between selecting a batch and creating its request preserves unacknowledged evidence', async () => {
  const h = syncHarness();
  const readSession = h.db.getSession;
  h.db.getSession = async (id: string) => { h.setUser('A'); return readSession(id); };
  assert.equal((await h.module.syncFieldOutbox(undefined, true)).error, 'tracking_account_changed');
  assert.equal(h.wasAcknowledged(), false);
  assert.equal(h.queue.length, 2);
});

function trackerHarness(options: { precise?: boolean; background?: boolean; services?: boolean; registers?: boolean; nativeError?: boolean; expoGo?: boolean; checkedIn?: boolean } = {}) {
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
  const appState = { currentState: 'active' };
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
    'react-native': { AppState: appState, PermissionsAndroid: {}, Platform: { OS: 'android', Version: 32 } },
    '@/lib/location-service': {},
    '@/lib/storage': { getCurrentUser: async () => user ? { id: user } : null, isCheckedIn: async () => options.checkedIn !== false },
    '../api': { getTrackingRestorationContext: () => readProof() },
    '../request-error': { restorationFailure },
    '@/lib/attendance-background': {
      suspendAttendanceWatchdogForFieldTracking: async () => undefined,
      resumeAttendanceWatchdogAfterFieldTracking: async () => { resumed += 1; },
    },
    '../config': { fieldTrackingConfig: { isExpoGo: Boolean(options.expoGo), locationTaskName: 'test-task' } },
    '../task-names': { LEGACY_FIELD_TRACKING_LOCATION_TASKS: [] },
    './capture': { waitForFieldCaptures: async () => undefined, persistFieldLocation: async () => undefined },
    './database': {
      getActiveSession: async () => session,
      createSession: async (value: any, attendance?: any) => { session = value; if(attendance){states.set(`tracking_attendance:${value.id}`,attendance.id);states.set(`tracking_attendance_context:${value.id}`,JSON.stringify(attendance));} },
      getState: async (key: string) => states.get(key) ?? null,
      setSessionCompanyIfMissing: async () => undefined,
      completeActiveSession: async () => { completed = true; session = null; },
      setState: async (key: string, value: string) => { states.set(key, value); },
    },
    './sync': { syncFieldOutbox: async () => ({ uploaded: 0 }) }, './heartbeat': heartbeat,
  });
  return { module, states, location, heartbeat, appState, registered: () => registered, nativeStarts: () => nativeStarts, completed: () => completed, resumed: () => resumed,
    session: () => session, setSession: (value: any) => { session = value; },
    setUser: (id: string | null) => { user = id; }, proof,
    readProof: (read: () => Promise<any>) => { readProof = read; } };
}

test('explicit tracking retry re-registers a reported-active producer without rotating attendance or queued session', async () => {
  const h = trackerHarness(); await h.module.reconcileFieldTracking('A');
  const session = h.session();
  await h.module.reconcileFieldTracking('A'); assert.equal(h.nativeStarts(), 1, 'passive reconciliation does not churn native services');
  assert.equal(h.states.get('tracker_state'),'starting','registration without a callback cannot become healthy on a passive retry');
  await h.module.reconcileFieldTracking('A', undefined, undefined, { restartNative: true });
  assert.equal(h.nativeStarts(), 2); assert.equal(h.session(), session); assert.equal(h.completed(), false);
  assert.equal(h.states.get('tracking_attendance:session-A'), 'checkin-A');
});

test('explicit retry retains the local session and restores attendance protection if native restart fails', async () => {
  const h = trackerHarness(); await h.module.reconcileFieldTracking('A'); const session = h.session();
  h.location.startLocationUpdatesAsync = async () => { throw Error('restart denied'); };
  await assert.rejects(h.module.reconcileFieldTracking('A', undefined, undefined, { restartNative: true }), /restart denied/);
  assert.equal(h.session(), session); assert.equal(h.completed(), false); assert.equal(h.resumed(), 1);
  assert.equal(h.states.get('tracker_state'), 'degraded');
});

test('verified new shift remains bound and can recover offline after native startup fails',async()=>{
  const h=trackerHarness();h.setSession(null);
  const start=h.location.startLocationUpdatesAsync;
  h.location.startLocationUpdatesAsync=async()=>{throw Error('native startup interrupted');};
  await assert.rejects(h.module.reconcileFieldTracking('A'),/native startup interrupted/);
  const session=h.session();assert.ok(session);
  assert.equal(h.states.get(`tracking_attendance:${session.id}`),'checkin-A');
  assert.equal(JSON.parse(h.states.get(`tracking_attendance_context:${session.id}`)!).userId,'A');
  h.location.startLocationUpdatesAsync=start;
  h.readProof(async()=>{throw new FieldRequestError('offline');});
  assert.equal(await h.module.reconcileFieldTracking('A'),true);
  assert.equal(h.session(),session);assert.equal(h.registered(),true);
});

test('retry in background or a failed stop never starts another producer', async () => {
  const h = trackerHarness(); await h.module.reconcileFieldTracking('A');
  h.appState.currentState = 'background';
  await assert.rejects(h.module.reconcileFieldTracking('A', undefined, undefined, { restartNative: true }), /visible/);
  assert.equal(h.registered(), true); assert.equal(h.nativeStarts(), 1);
  const fresh = trackerHarness(); fresh.setSession(null); fresh.appState.currentState = 'background';
  await assert.rejects(fresh.module.reconcileFieldTracking('A', undefined, undefined, { restartNative: true }), /visible/);
  assert.equal(fresh.nativeStarts(), 0);
  h.appState.currentState = 'active'; h.location.stopLocationUpdatesAsync = async () => {};
  await assert.rejects(h.module.reconcileFieldTracking('A', undefined, undefined, { restartNative: true }), /did not stop/);
  assert.equal(h.nativeStarts(), 1);
  h.location.stopLocationUpdatesAsync = async () => { throw Error('stop failed'); };
  await assert.rejects(h.module.reconcileFieldTracking('A', undefined, undefined, { restartNative: true }), /stop failed/);
  assert.equal(h.nativeStarts(), 1); assert.equal(h.resumed(), 0); assert.equal(h.completed(), false);
});

test('sign-out arriving during explicit native restart wins without starting a replacement', async () => {
  const h = trackerHarness(); await h.module.reconcileFieldTracking('A');
  let release!: () => void; let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const stop = h.location.stopLocationUpdatesAsync;
  h.location.stopLocationUpdatesAsync = async () => { await stop(); entered(); await new Promise<void>(resolve => { release = resolve; }); };
  const retry = h.module.reconcileFieldTracking('A', undefined, undefined, { restartNative: true });
  const rejected = assert.rejects(retry, /state changed/);
  await ready; const logout = h.module.stopFieldTrackingForSignOut();
  release(); await Promise.all([rejected, logout]);
  assert.equal(h.nativeStarts(), 1); assert.equal(h.registered(), false);
});

test('attendance manual-retry option reaches reconciliation while automatic restores remain passive', async () => {
  const calls: any[][] = [];
  const lifecycle = loadNativeModule('lib/field-tracking/attendance-lifecycle.ts', {
    './tracking/tracker': { reconcileFieldTracking: async (...args: any[]) => { calls.push(args); return true; } },
    './tracking/database': {}, './api': {}, './visit-navigation-lifecycle': { notifyVisitNavigationCheckout: () => undefined },
  });
  await lifecycle.restoreFieldTrackingForActiveAttendance({ id: 'A' }, { type: 'checkin' });
  await lifecycle.restoreFieldTrackingForActiveAttendance({ id: 'A' }, { type: 'checkin' }, { restartNative: true });
  assert.equal(calls[0][3]?.restartNative, undefined); assert.equal(calls[1][3].restartNative, true);
  await lifecycle.restoreFieldTrackingForActiveAttendance({ id: 'A' });
  assert.equal(calls[2][1], undefined, 'resume must let reconciliation use server proof or its verified offline binding');
});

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

test('policy-stop rechecks session and account inside the lifecycle queue before changing policy or stopping capture',async()=>{
  const h=trackerHarness();await h.module.restoreFieldTracker('A');
  await h.module.stopFieldTrackingForPolicy('old-session','A');
  assert.equal(h.registered(),true);assert.equal(h.states.get('tracking_policy:A'),undefined);
  await h.module.stopFieldTrackingForPolicy(h.session().id,'B');assert.equal(h.registered(),true);
  await h.module.stopFieldTrackingForPolicy(h.session().id,'A');
  assert.equal(h.registered(),false);assert.equal(h.states.get('tracking_policy:A'),'0');assert.equal(h.completed(),true);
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

test('an overnight verified shift survives offline native recovery, but confirmed checkout stops it',async()=>{
  const h=trackerHarness();
  h.proof.active.timestamp=new Date(Date.now()-25*3600000).toISOString();
  await h.module.reconcileFieldTracking('A');
  const session=h.session(), binding=h.states.get('tracking_attendance_context:session-A');
  assert.equal(JSON.parse(binding!).timestamp,h.proof.active.timestamp);
  await h.location.stopLocationUpdatesAsync();
  h.readProof(async()=>{throw new FieldRequestError('offline');});
  assert.equal(await h.module.reconcileFieldTracking('A'),true);
  assert.equal(h.session(),session);assert.equal(h.nativeStarts(),2);assert.equal(h.registered(),true);
  assert.equal(h.states.get('tracking_attendance_context:session-A'),binding);
  h.readProof(async()=>({...h.proof,active:null}));
  assert.equal(await h.module.reconcileFieldTracking('A'),false);
  assert.equal(h.registered(),false);assert.equal(h.completed(),true);
});

test('silent registered overnight recovery keeps the original session and respects its durable retry budget',async()=>{
  const h=trackerHarness();h.setSession({...h.session(),startedAt:new Date(Date.now()-12*3600000).toISOString()});
  await h.location.startLocationUpdatesAsync(); const original=h.session();
  await h.module.reconcileFieldTracking('A');
  assert.equal(h.session(),original);assert.equal(h.nativeStarts(),2);assert.equal(h.states.get('tracker_state'),'starting');
  await assert.rejects(h.module.reconcileFieldTracking('A'),/waiting/);assert.equal(h.nativeStarts(),2);
  const first=JSON.parse(h.states.get('native_recovery')!);first.at-=300001;h.states.set('native_recovery',JSON.stringify(first));
  await h.module.reconcileFieldTracking('A');assert.equal(h.nativeStarts(),3);
  const last=JSON.parse(h.states.get('native_recovery')!);last.at-=300001;h.states.set('native_recovery',JSON.stringify(last));
  await assert.rejects(h.module.reconcileFieldTracking('A'),/still missing/);assert.equal(h.completed(),false);
  h.states.set('capture_diagnostics',JSON.stringify({...readCaptureDiagnostics(null,original.id),lastCallbackAt:new Date().toISOString()}));
  await h.module.reconcileFieldTracking('A');assert.equal(h.nativeStarts(),3);assert.equal(h.states.get('last_tracker_error'),'');
});

test('passive restore cannot start from background or treat a failed registration read as stopped',async()=>{
  const h=trackerHarness();h.appState.currentState='background';
  await assert.rejects(h.module.reconcileFieldTracking('A'),/Open attendance/);assert.equal(h.nativeStarts(),0);assert.equal(h.completed(),false);
  h.appState.currentState='active';h.location.hasStartedLocationUpdatesAsync=async()=>{throw Error('registration unavailable');};
  await assert.rejects(h.module.reconcileFieldTracking('A'),/registration unavailable/);assert.equal(h.nativeStarts(),0);
});

test('delayed attendance cleanup cannot close a replacement shift; unknown binding requires authoritative recovery',async()=>{
  const h=trackerHarness();await h.module.reconcileFieldTracking('A');
  assert.equal(await h.module.stopFieldTrackingForAttendanceEnd('A','older-checkin'),false);assert.equal(h.registered(),true);assert.equal(h.completed(),false);
  h.states.delete('tracking_attendance:session-A');h.readProof(async()=>{throw Error('offline');});
  await assert.rejects(h.module.stopFieldTrackingForAttendanceEnd('A','checkin-A'),/offline/);assert.equal(h.completed(),false);
  h.readProof(async()=>({...h.proof,active:null}));assert.equal(await h.module.stopFieldTrackingForAttendanceEnd('A','checkin-A'),true);
  assert.equal(h.registered(),false);assert.equal(h.completed(),true);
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
  assert.equal(h.states.get('tracker_state'), 'starting', 'registration waits for actual native callback evidence');
  assert.equal(h.states.get('last_tracker_error'), '');
});

test('sign-out stops local capture without final GPS or attendance/network writes', async () => {
  const h = trackerHarness();
  await h.module.restoreFieldTracker('A');
  await h.module.stopFieldTrackingForSignOut();
  assert.equal(h.completed(), true);
  assert.equal(h.states.get('tracker_state'), 'stopped');
});

test('native stop rejection or no-op cannot claim stopped and permits a later stop retry', async () => {
  for (const noOp of [false, true]) {
    const h = trackerHarness(); await h.module.restoreFieldTracker('A');
    const stop = h.location.stopLocationUpdatesAsync;
    h.location.stopLocationUpdatesAsync = async () => { if (!noOp) throw Error('native stop failed'); };
    await assert.rejects(h.module.stopFieldTracking('A', false), /stop/);
    assert.equal(h.states.get('tracker_state'), 'degraded');
    assert.equal(h.registered(), true); assert.equal(h.completed(), false);
    assert.equal(h.resumed(), 0, 'do not introduce a competing watchdog');
    h.location.stopLocationUpdatesAsync = stop;
    await h.module.stopFieldTracking('A', false);
    assert.equal(h.registered(), false);assert.equal(h.completed(), true);
    assert.equal(h.states.get('tracker_state'), 'stopped');
  }
});

test('failed native stop during sign-out closes local ownership but reports interruption truthfully', async () => {
  const h = trackerHarness();await h.module.restoreFieldTracker('A');
  h.location.stopLocationUpdatesAsync = async () => { throw Error('native stop failed'); };
  await assert.rejects(h.module.stopFieldTrackingForSignOut(), /native stop failed/);
  assert.equal(h.completed(), true, 'a signed-out user must have no active local capture session');
  assert.equal(h.states.get('tracker_state'), 'degraded');
  assert.match(h.states.get('last_tracker_error') || '', /native stop failed/);
});

test('unknown native registration is an error rather than proof a producer stopped', async () => {
  const h = trackerHarness();await h.module.restoreFieldTracker('A');
  h.location.hasStartedLocationUpdatesAsync = async () => { throw Error('native lookup failed'); };
  await assert.rejects(h.module.stopFieldTracking('A', false), /native lookup failed/);
  assert.equal(h.completed(), false);assert.equal(h.states.get('tracker_state'), 'degraded');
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

test('duplicate, contradictory or malformed acknowledgements retain the entire pending batch',async()=>{
  const valid={accepted:[{pointId:'b1'}],rejected:[],committedAt:'2026-12-01T03:00:00.000Z'};
  for(const response of [
    {...valid,accepted:[{pointId:'b1'},{pointId:'b1'}]},
    {...valid,rejected:[{pointId:'b1',reason:'invalid'}]},
    {...valid,accepted:[],rejected:[{pointId:'b1',reason:'invalid'},{pointId:'b1',reason:'invalid'}]},
    {...valid,rejected:[{reason:'invalid'}]},
    {...valid,accepted:null}, {...valid,committedAt:'not-a-date'},
  ]){
    const h=syncHarness();h.api.uploadFieldPoints=async()=>response as any;
    assert.equal((await h.module.syncFieldOutbox('B',true)).error,'invalid_server_acknowledgement');
    assert.equal(h.wasAcknowledged(),false);assert.equal(h.queue.length,2);
  }
});

test('historical upload acknowledgement cannot overwrite current shift receipt',async()=>{
  const h=syncHarness();h.db.getActiveSession=async()=>({id:'replacement'});
  const receipt=JSON.stringify({sessionId:'replacement',at:'2026-12-01T06:00:00.000Z'});
  h.states.set('last_server_acknowledgement',receipt);h.states.set('last_successful_upload_at','current-upload');
  assert.equal((await h.module.syncFieldOutbox('B',true)).uploaded,1);
  assert.equal(h.states.get('last_server_acknowledgement'),receipt);
  assert.equal(h.states.get('last_successful_upload_at'),'current-upload');
});

test('offline, failed and recovered uploads retain sanitized original-session evidence',async()=>{
  const h=syncHarness();h.setOnline(false);await h.module.syncFieldOutbox('B',true);
  let summary=JSON.parse(h.uploadHistory.get('session-B')!);assert.equal(summary.lastOutcome,'offline');assert.equal(summary.attempts,0);
  h.setOnline(true);const upload=h.api.uploadFieldPoints;
  h.api.uploadFieldPoints=async()=>{throw new FieldRequestError('private server body token',503);};
  await h.module.syncFieldOutbox('B',true);
  summary=JSON.parse(h.uploadHistory.get('session-B')!);assert.equal(summary.failures,1);assert.equal(summary.lastFailureCode,'server_error');
  assert.doesNotMatch(JSON.stringify(summary),/private|token|latitude|longitude/);
  h.api.uploadFieldPoints=upload;h.db.getActiveSession=async()=>({id:'replacement'});
  await h.module.syncFieldOutbox('B',true);summary=JSON.parse(h.uploadHistory.get('session-B')!);
  assert.equal(summary.attempts,2);assert.equal(summary.acceptedPoints,1);assert.equal(summary.failures,1);assert.equal(summary.lastOutcome,'acknowledged');
});

test('local acknowledgement failure stays retryable and is distinct from a server failure',async()=>{
  const h=syncHarness(),acknowledge=h.db.acknowledgeUploadBatch;
  h.db.acknowledgeUploadBatch=async()=>{throw Error('sqlite failed');};
  assert.equal((await h.module.syncFieldOutbox('B',true)).error,'sqlite failed');assert.equal(h.queue.length,2);
  assert.equal(JSON.parse(h.uploadHistory.get('session-B')!).lastFailureCode,'local_ack_failed');
  h.db.acknowledgeUploadBatch=acknowledge;assert.equal((await h.module.syncFieldOutbox('B',true)).uploaded,1);
});

test('optional upload diagnostics cannot prevent network send, acknowledgement or handled failure',async()=>{
  const h=syncHarness();h.db.recordSessionUploadDiagnostic=async()=>{throw Error('diagnostic unavailable');};
  h.setFailUpload(true);assert.equal((await h.module.syncFieldOutbox('B',true)).error,'server_outage');assert.equal(h.queue.length,2);
  h.setFailUpload(false);assert.equal((await h.module.syncFieldOutbox('B',true)).uploaded,1);assert.equal(h.queue.length,1);
});

test('partial acknowledgements retry only omitted points in original order and count unique local acknowledgements',async()=>{
  const h=syncHarness();h.queue.push({pointId:'b2',sessionId:'session-B',sequence:2,capturedAt:'2026-12-01T02:00:10.000Z'});
  const batches:string[][]=[];
  h.api.uploadFieldPoints=async(_session,points)=>{
    batches.push(points.map(point=>point.pointId));
    assert.equal(points.at(-1).capturedAt,'2026-12-01T02:00:10.000Z');
    return {accepted:[{pointId:points[0].pointId}],rejected:[],committedAt:'2026-12-01T03:00:00.000Z'};
  };
  assert.equal((await h.module.syncFieldOutbox('B',true)).uploaded,2);
  assert.deepEqual(batches,[['b1','b2'],['b2']]);
  const summary=JSON.parse(h.uploadHistory.get('session-B')!);
  assert.equal(summary.attempts,2);assert.equal(summary.acceptedPoints,2);
});

function backgroundHarness(failTimestamp?: number, coalesced = false) {
  let handler: ((input: any) => Promise<void>) | undefined;
  const states = new Map<string, string>();
  const captured: number[] = [];
  let uploads = 0;
  let heartbeats = 0;
  let uploadWork=async()=>{};
  let sessionId = 'session';
  let captureWork = async () => {};
  let attendanceWork = async () => {};
  let sessionReadFails = false;
  const owners: string[] = [];
  const deliveries: {id:string;receivedAt:number}[]=[];
  const heartbeatSessions: (string | undefined)[]=[];
  let deliveryWork=async()=>{};
  const captureReceiptTimes: (number|undefined)[]=[];
  loadNativeModule('lib/field-tracking/background-task.ts', {
    'expo-location': {},
    'expo-task-manager': { isTaskDefined: () => false, defineTask: (_name: string, task: typeof handler) => { handler = task; } },
    '@/lib/attendance-background': { processAttendanceLocationBatch: async () => attendanceWork() },
    './config': { fieldTrackingConfig: { locationTaskName: 'test' } },
    './tracking/capture': { recordFieldLocationDelivery:async(id:string,receivedAt:number)=>{deliveries.push({id,receivedAt});await deliveryWork();},
      persistFieldLocation: async (fix: any, source: string, expectedSessionId?: string, receivedAt?:number) => {
      captureReceiptTimes.push(receivedAt);
      assert.equal(source, 'background');
      if (expectedSessionId && expectedSessionId !== sessionId) return null;
      owners.push(sessionId);
      const capturedSession = sessionId;
      await captureWork();
      if (fix.timestamp === failTimestamp) throw new Error('sqlite_write_failed');
      captured.push(fix.timestamp);
      if (coalesced) return null;
      return { sessionId: capturedSession, routeEligible: fix.good, rejectionReason: fix.good ? null : 'weak_accuracy' };
    } },
    './tracking/database': { getActiveSession: async () => { if(sessionReadFails) throw Error('sqlite unavailable'); return { id: sessionId }; },
      setActiveSessionStates: async (id: string, values: Record<string,string>) => { if(id !== sessionId) return false; for(const [key,value] of Object.entries(values)) states.set(key,value); return true; },
      setState: async (key: string, value: string) => { states.set(key, value); } },
    './tracking/sync': { syncFieldOutbox: async () => { uploads++; await uploadWork(); } },
    './tracking/heartbeat': { maybeSendFieldHeartbeat: async (input?:{sessionId?:string}) => { heartbeatSessions.push(input?.sessionId);heartbeats++; } },
  });
  return { run: (locations: any[]) => handler!({ data: { locations } }), fail:()=>handler!({error:{message:'native callback failure'}}), setUpload:(work:()=>Promise<void>)=>{uploadWork=work;}, states, captured,
    uploads: () => uploads, heartbeats: () => heartbeats, owners, deliveries, captureReceiptTimes, heartbeatSessions,
    setDelivery:(work:()=>Promise<void>)=>{deliveryWork=work;},
    setSession: (id: string) => { sessionId = id; }, setCapture: (work: () => Promise<void>) => { captureWork = work; },
    failSessionRead: () => { sessionReadFails = true; },
    setAttendance: (work: () => Promise<void>) => { attendanceWork = work; } };
}

test('native task records one delivery including empty/error callbacks and shares its receipt time across fixes',async()=>{
  const h=backgroundHarness();await h.run([{timestamp:1,good:true},{timestamp:2,good:true}]);
  assert.equal(h.deliveries.length,1);
  assert.ok(Number.isFinite(h.deliveries[0].receivedAt));
  assert.deepEqual(h.captureReceiptTimes,[h.deliveries[0].receivedAt,h.deliveries[0].receivedAt]);
  await h.run([]);await h.fail();assert.equal(h.deliveries.length,3);
  assert.equal(h.captured.length,2);
});

test('a native batch cannot move remaining fixes or state into a replacement shift', async () => {
  const h = backgroundHarness();
  h.setCapture(async () => { h.setSession('replacement'); });
  h.states.set('tracker_state', 'starting');
  await h.run([{ timestamp: 1, good: true }, { timestamp: 2, good: true }]);
  assert.deepEqual(h.owners, ['session']);
  assert.equal(h.states.get('tracker_state'), 'starting');
  const checkout = backgroundHarness();
  checkout.setAttendance(async () => { checkout.setSession('replacement'); });
  checkout.states.set('tracker_state', 'stopped');
  await checkout.run([{ timestamp: 1, good: true }]);
  assert.equal(checkout.states.get('tracker_state'), 'stopped');
});

test('field database failure does not prevent independent attendance location processing', async () => {
  const h = backgroundHarness(); let attendanceCalls = 0;
  h.failSessionRead(); h.setAttendance(async () => { attendanceCalls++; });
  await h.run([{ timestamp: 1, good: true }]);
  assert.equal(attendanceCalls, 1); assert.equal(h.captured.length, 0);
  assert.equal(h.states.size, 0); assert.equal(h.heartbeats(), 0); assert.equal(h.uploads(), 1);
});

test('coalesced stationary callbacks still retry older offline queue work', async () => {
  const h=backgroundHarness(undefined,true);
  await h.run([{timestamp:1,good:true}]);
  assert.equal(h.uploads(),1);assert.equal(h.heartbeats(),1);
});

test('a deferred native batch is captured chronologically without changing native input or timestamps', async () => {
  const h = backgroundHarness();
  const locations = [{ timestamp: 3, good: true }, { timestamp: 1, good: true }, { timestamp: 2, good: true }];
  await h.run(locations);
  assert.deepEqual(h.captured, [1, 2, 3]);
  assert.deepEqual(locations.map(fix => fix.timestamp), [3, 1, 2]);
  assert.equal(h.uploads(), 1);
});

test('native task errors publish degraded health and retry retained queue work', async () => {
  const h=backgroundHarness();await h.fail();
  assert.equal(h.states.get('tracker_state'),'degraded');
  assert.equal(h.states.get('last_tracker_error'),'native callback failure');
  assert.equal(h.uploads(),1);assert.equal(h.heartbeats(),1);
});

test('delayed native error heartbeat stays bound to its original shift, and unknown ownership sends no heartbeat',async()=>{
  const h=backgroundHarness();h.setDelivery(async()=>{h.setSession('replacement');});
  h.states.set('tracker_state','starting');await h.fail();
  assert.deepEqual(h.heartbeatSessions,['session']);assert.equal(h.states.get('tracker_state'),'starting');
  const unknown=backgroundHarness();unknown.failSessionRead();await unknown.fail();
  assert.equal(unknown.uploads(),1);assert.equal(unknown.heartbeats(),0);
});

test('a slow queue upload does not delay the independent background health attempt',async()=>{
  const h=backgroundHarness();let release!:()=>void;
  h.setUpload(()=>new Promise<void>(resolve=>{release=resolve;}));
  const task=h.run([{timestamp:1,good:true}]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.uploads(),1);assert.equal(h.heartbeats(),1);
  release();await task;
});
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


test('confirmed checked-out idle sessions do not call restoration or report false offline tracking failure', async () => {
  const h = trackerHarness({ checkedIn: false }); h.setSession(null);
  let calls = 0; h.readProof(async () => { calls++; throw Error('offline'); });
  assert.equal(await h.module.reconcileFieldTracking('A', null), false);
  assert.equal(calls, 0); assert.equal(h.states.get('last_tracker_error'), ''); assert.equal(h.nativeStarts(), 0);
});

test('Expo Go restoration reports its runtime limitation before misleading server errors and preserves the local segment', async () => {
  const h = trackerHarness({ expoGo: true }); let calls = 0;
  h.readProof(async () => { calls++; throw Error('offline'); });
  await assert.rejects(h.module.reconcileFieldTracking('A'), /unavailable in Expo Go/);
  assert.equal(calls, 0); assert.equal(h.completed(), false); assert.equal(h.nativeStarts(), 0);
  assert.equal(h.states.get('last_restoration_error_code'), 'unsupported_runtime');
});

test('definitive server session/access/identity rejection cannot resume capture using cached tracking permission', async () => {
  for (const status of [401, 403, 409]) {
    const h = trackerHarness(); await h.module.reconcileFieldTracking('A');
    h.readProof(async () => { throw new FieldRequestError('private response body', status); });
    await assert.rejects(h.module.reconcileFieldTracking('A'));
    assert.equal(h.registered(), false); assert.equal(h.completed(), false);
    assert(!h.states.get('last_tracker_error')?.includes('private response body'));
  }
});

test('a stale active hint cannot revive an overnight shift after local checkout while offline',async()=>{
  const options={checkedIn:true};const h=trackerHarness(options);
  await h.module.reconcileFieldTracking('A');const original=h.session();options.checkedIn=false;
  h.readProof(async()=>{throw new FieldRequestError('offline');});
  await assert.rejects(h.module.reconcileFieldTracking('A',h.proof.active),/Connect to the server/);
  assert.equal(h.registered(),false);assert.equal(h.session(),original);assert.equal(h.completed(),false);
});

test('delayed old-attendance cleanup leaves replacement visit navigation alone',async()=>{
  let applies=false,notifications=0,stops=0;
  const lifecycle=loadNativeModule('lib/field-tracking/attendance-lifecycle.ts',{
    './tracking/tracker':{stopFieldTrackingForAttendanceEnd:async()=>applies,stopFieldTracking:async()=>{stops++;}},
    './tracking/database':{},'./api':{},'./visit-navigation-lifecycle':{notifyVisitNavigationCheckout:()=>{notifications++;}},
  });
  await lifecycle.stopFieldTrackingForCheckOut('A','old');assert.equal(notifications,0);assert.equal(stops,0);
  applies=true;await lifecycle.stopFieldTrackingForCheckOut('A','current');assert.equal(notifications,1);
  await lifecycle.stopFieldTrackingForCheckOut('A');assert.equal(notifications,2);assert.equal(stops,0);
});

test('unknown Android precision never silently starts a precise route producer',async()=>{
  const h=trackerHarness();h.location.getForegroundPermissionsAsync=async()=>({granted:true} as any);
  await assert.rejects(h.module.reconcileFieldTracking('A'),/precise/i);assert.equal(h.nativeStarts(),0);
});

test('stale checkout queued behind restoration cannot cancel or stop the restored shift',async()=>{
  const h=trackerHarness();let release!:()=>void,entered!:()=>void;
  const ready=new Promise<void>(resolve=>{entered=resolve;});
  h.readProof(async()=>{entered();await new Promise<void>(resolve=>{release=resolve;});return h.proof;});
  const restoring=h.module.reconcileFieldTracking('A');await ready;
  const cleanup=h.module.stopFieldTrackingForAttendanceEnd('A','older');release();
  assert.equal(await restoring,true);assert.equal(await cleanup,false);assert.equal(h.registered(),true);
});

test('confirmed local checkout cleanup stops an orphan registration, while a new check-in keeps it',async()=>{
  for(const checkedIn of [false,true]){
    const h=trackerHarness({checkedIn});h.setSession(null);await h.location.startLocationUpdatesAsync();
    assert.equal(await h.module.stopFieldTrackingForAttendanceEnd('A','old'),!checkedIn);
    assert.equal(h.registered(),checkedIn);
  }
});

test('checkout cleanup can resume after local segment completion without closing a newly active attendance',async()=>{
  const h=trackerHarness({checkedIn:true});h.setSession(null);
  h.readProof(async()=>{throw Error('offline');});
  await assert.rejects(h.module.stopFieldTrackingForAttendanceEnd('A','old'),/offline/);
  h.readProof(async()=>({...h.proof,active:null}));
  assert.equal(await h.module.stopFieldTrackingForAttendanceEnd('A','old'),true);
  h.readProof(async()=>({...h.proof,active:{...h.proof.active,id:'new'}}));
  assert.equal(await h.module.stopFieldTrackingForAttendanceEnd('A','old'),false);
});

test('legacy unbound checkout receipts require current server closure and cannot stop a replacement shift',async()=>{
 const h=trackerHarness();await h.module.reconcileFieldTracking('A');
 assert.equal(await h.module.stopFieldTrackingForAttendanceEnd('A'),false);assert.equal(h.registered(),true);
 h.readProof(async()=>{throw Error('offline');});await assert.rejects(h.module.stopFieldTrackingForAttendanceEnd('A'),/offline/);assert.equal(h.registered(),true);
 h.readProof(async()=>({...h.proof,active:null}));assert.equal(await h.module.stopFieldTrackingForAttendanceEnd('A'),true);assert.equal(h.registered(),false);
});

test('admin tracking OFF does not end visit navigation while attendance is still active',async()=>{
 const h=trackerHarness();let ended=0;
 h.proof.enabled=false;
 assert.equal(await h.module.reconcileFieldTracking('A',undefined,undefined,{onAttendanceEnded:()=>{ended++;}}),false);
 assert.equal(ended,0);
 h.readProof(async()=>({...h.proof,active:null}));
 assert.equal(await h.module.reconcileFieldTracking('A',undefined,undefined,{onAttendanceEnded:()=>{ended++;}}),false);
 assert.equal(ended,1);
});
