import * as Crypto from 'expo-crypto';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { AppState, PermissionsAndroid, Platform, type AppStateStatus } from 'react-native';
import { getCurrentPositionWithTimeout } from '@/lib/location-service';
import { getCurrentUser, isCheckedIn } from '@/lib/storage';
import { getTrackingRestorationContext, type TrackingRestorationContext } from '../api';
import { restorationFailure } from '../request-error';
import {
  resumeAttendanceWatchdogAfterFieldTracking,
  suspendAttendanceWatchdogForFieldTracking,
} from '@/lib/attendance-background';
import { fieldTrackingConfig } from '../config';
import { LEGACY_FIELD_TRACKING_LOCATION_TASKS } from '../task-names';
import type { TrackingSession } from '../types';
import { persistFieldLocation, waitForFieldCaptures } from './capture';
import { completeActiveSession, createSession, getActiveSession, getState, setSessionCompanyIfMissing, setState, type TrackingAttendanceBinding } from './database';
import { recordDiagnosticObservation } from './diagnostic-recorder';
import { syncFieldDiagnosticOutbox } from './diagnostic-sync';
import { syncFieldOutbox } from './sync';
import { maybeSendFieldHeartbeat } from './heartbeat';
import { decideNativeRecovery } from './native-recovery';

let lifecycleTail: Promise<unknown> = Promise.resolve();
let lifecycleRevision = 0;
function serializeLifecycle<T>(work: () => Promise<T>): Promise<T> {
  const next = lifecycleTail.then(work);
  lifecycleTail = next.catch(() => undefined);
  return next;
}

let foregroundSubscription: Location.LocationSubscription | null = null;
let appStateSubscription: { remove: () => void } | null = null;
let syncTimer: ReturnType<typeof setInterval> | null = null;

export async function readFieldPermissions() {
  const foreground = await Location.getForegroundPermissionsAsync();
  const background = await Location.getBackgroundPermissionsAsync().catch(() => null);
  const locationServicesEnabled = await Location.hasServicesEnabledAsync();
  const taskManagerAvailable = await TaskManager.isAvailableAsync().catch(() => false);
  const backgroundCapable = !fieldTrackingConfig.isExpoGo && taskManagerAvailable;
  return {
    precisePermission: foreground.granted && (Platform.OS !== 'android' || foreground.android?.accuracy === 'fine'),
    backgroundPermission: backgroundCapable ? Boolean(background?.granted) : false,
    locationServicesEnabled,
    backgroundCapable,
  };
}

async function requestPermissions() {
  const foreground = await Location.requestForegroundPermissionsAsync();
  if (!foreground.granted) return readFieldPermissions();
  if (Platform.OS === 'android' && Number(Platform.Version) >= 33 && !fieldTrackingConfig.isExpoGo) {
    await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(() => undefined);
  }
  let current = await readFieldPermissions();
  if (!current.locationServicesEnabled && Platform.OS === 'android') {
    await Location.enableNetworkProviderAsync().catch(() => undefined);
    current = await readFieldPermissions();
  }
  if (current.backgroundCapable && !current.backgroundPermission) {
    await Location.requestBackgroundPermissionsAsync();
  }
  return readFieldPermissions();
}

/** Check every prerequisite before attendance is committed. */
export async function prepareFieldTrackingForCheckIn(): Promise<void> {
  if (fieldTrackingConfig.isExpoGo) {
    throw new Error('Expo Go cannot keep tracking after the app closes. Install the latest development or production build before checking in.');
  }
  const permissions = await requestPermissions();
  if (!permissions.locationServicesEnabled) throw new Error('Turn on device location before checking in.');
  if (!permissions.precisePermission) throw new Error('Allow precise location before checking in.');
  if (permissions.backgroundCapable && !permissions.backgroundPermission) {
    throw new Error('Allow background location (all the time) before checking in.');
  }
  if (!permissions.backgroundCapable) {
    throw new Error('This app build cannot run background tracking. Install the latest build.');
  }
}

async function getInitialFix(): Promise<Location.LocationObject> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let subscription: Location.LocationSubscription | null = null;
    let best: Location.LocationObject | null = null;
    const finish = (location: Location.LocationObject | null, error?: Error) => {
      if (settled) return;
      settled = true;
      subscription?.remove();
      clearTimeout(timeout);
      if (location) resolve(location);
      else reject(error ?? new Error('initial_gps_unavailable'));
    };
    const timeout = setTimeout(() => {
      const accuracy = best?.coords.accuracy ?? Number.POSITIVE_INFINITY;
      finish(best && accuracy <= fieldTrackingConfig.initialFixFallbackM ? best : null, new Error('Move outdoors and retry; a reliable GPS fix was not available.'));
    }, 30_000);
    void Location.watchPositionAsync(
      { accuracy: Location.Accuracy.High, timeInterval: 1_000, distanceInterval: 0, mayShowUserSettingsDialog: true },
      (location) => {
        if ((location.coords.accuracy ?? Infinity) < (best?.coords.accuracy ?? Infinity)) best = location;
        if ((location.coords.accuracy ?? Infinity) <= fieldTrackingConfig.initialFixTargetM) finish(location);
      },
      () => finish(null, new Error('Live GPS location is unavailable.')),
    ).then((value) => {
      subscription = value;
      if (settled) value.remove();
    }).catch(() => finish(null, new Error('Live GPS location is unavailable.')));
  });
}

async function startForegroundWatcher(): Promise<void> {
  if (foregroundSubscription) return;
  foregroundSubscription = await Location.watchPositionAsync(
    {
      accuracy: Location.Accuracy.High,
      timeInterval: fieldTrackingConfig.captureTimeMs,
      distanceInterval: fieldTrackingConfig.captureDistanceM,
      mayShowUserSettingsDialog: true,
    },
    (location) => {
      void persistFieldLocation(location, 'foreground')
        .then(async (point) => {
          await Promise.all([
            setState('tracker_state', 'tracking'),
            setState('last_tracker_error', ''),
          ]);
          await maybeSendFieldHeartbeat({ locations: [location], capturedPoint: point });
        })
        .catch((error: unknown) => setState('last_tracker_error', error instanceof Error ? error.message : 'foreground_capture_failed'));
    },
    (message) => void setState('last_tracker_error', message || 'foreground_location_error'),
  );
}

function stopForegroundWatcher() {
  foregroundSubscription?.remove();
  foregroundSubscription = null;
}

function installExpoGoLifecycle() {
  if (appStateSubscription) return;
  appStateSubscription = AppState.addEventListener('change', (state: AppStateStatus) => {
    if (state === 'active') void getActiveSession().then((session) => session ? startForegroundWatcher() : undefined);
  });
}

function startSyncTimer() {
  if (!syncTimer) syncTimer = setInterval(() => {
    void syncFieldOutbox();
    void maybeSendFieldHeartbeat();
  }, fieldTrackingConfig.syncIntervalMs);
}

function stopSyncTimer() {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = null;
}

async function startNativeTask(restart = false, checkCurrent?: () => Promise<void>): Promise<void> {
  const assertVisibleRetry = () => {
    if (restart && AppState.currentState !== 'active') throw new Error('Open attendance and retry tracking while the app is visible.');
  };
  assertVisibleRetry();
  const started = await Location.hasStartedLocationUpdatesAsync(fieldTrackingConfig.locationTaskName);
  // Expo may restore registration after process/reboot recovery without being
  // allowed to promote its location foreground service. Never initiate a new
  // producer from a backgrounded UI reconciliation or assume a failed read is OFF.
  if ((!started || restart) && AppState.currentState !== 'active') {
    throw new Error('Open attendance to restart background tracking. Saved points are retained.');
  }
  // Establish ownership before checking registration. This also repairs an
  // older build that accidentally restarted the attendance watchdog after the
  // field task was already active.
  await suspendAttendanceWatchdogForFieldTracking();
  try {
    for (const taskName of LEGACY_FIELD_TRACKING_LOCATION_TASKS) {
      if (await Location.hasStartedLocationUpdatesAsync(taskName).catch(() => false)) {
        await Location.stopLocationUpdatesAsync(taskName).catch(() => undefined);
      }
    }
    if (started && !restart) return;
    if (started) {
      await checkCurrent?.();
      assertVisibleRetry();
      // An explicit retry must repair a registered-but-silent producer too.
      // Keep the same local session/queue; this is not an attendance checkout.
      await Location.stopLocationUpdatesAsync(fieldTrackingConfig.locationTaskName);
      if (await Location.hasStartedLocationUpdatesAsync(fieldTrackingConfig.locationTaskName)) {
        throw new Error('Background tracking did not stop. Reopen attendance and retry tracking.');
      }
    }
    await checkCurrent?.();
    assertVisibleRetry();
    if (AppState.currentState !== 'active') throw new Error('Open attendance to restart background tracking. Saved points are retained.');
    await Location.startLocationUpdatesAsync(fieldTrackingConfig.locationTaskName, {
      accuracy: Location.Accuracy.High,
      timeInterval: fieldTrackingConfig.captureTimeMs,
      distanceInterval: fieldTrackingConfig.captureDistanceM,
      // Let Android batch short bursts instead of waking JS for every fix. The
      // requested cadence is unchanged; actual delivery depends on Android.
      deferredUpdatesInterval: 10_000,
      deferredUpdatesDistance: fieldTrackingConfig.captureDistanceM,
      activityType: Location.ActivityType.OtherNavigation,
      pausesUpdatesAutomatically: false,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        notificationTitle: 'Work shift location tracking active',
        notificationBody: 'Your route is recorded while you are checked in.',
        notificationColor: '#1769D2',
        killServiceOnDestroy: false,
      },
    });
    if (!(await Location.hasStartedLocationUpdatesAsync(fieldTrackingConfig.locationTaskName))) {
      throw new Error('Background tracking did not register. Reopen the app and tap Retry tracking.');
    }
  } catch (error) {
    // Never leave attendance exit protection suspended when native field
    // tracking could not take ownership of the location stream.
    const stillRegistered = await Location.hasStartedLocationUpdatesAsync(fieldTrackingConfig.locationTaskName).catch(() => true);
    if (!stillRegistered) await resumeAttendanceWatchdogAfterFieldTracking().catch(() => undefined);
    throw error;
  }
}

async function restoreFieldTrackerInternal(employeeId?: string, checkCurrent?: () => Promise<void>, restartNative = false): Promise<void> {
  const session = await getActiveSession(employeeId);
  if (!session) return;
  const permissions = await readFieldPermissions();
  if (!permissions.locationServicesEnabled || !permissions.precisePermission) {
    await setState('tracker_state', 'degraded');
    await setState('tracking_runtime_state', permissions.locationServicesEnabled ? 'permission_blocked' : 'gps_degraded');
    const message = permissions.locationServicesEnabled ? 'Allow precise location, then retry tracking.' : 'Turn on device location, then retry tracking.';
    await setState('last_tracker_error', message);
    throw new Error(message);
  }
  if (permissions.backgroundCapable && !permissions.backgroundPermission) {
    await setState('tracker_state', 'degraded');
    await setState('tracking_runtime_state', 'permission_blocked');
    await setState('last_tracker_error', 'background_location_required_allow_all_the_time');
    throw new Error('Allow background location (all the time), then retry tracking.');
  }
  if (!permissions.backgroundCapable) {
    await setState('tracker_state', 'degraded');
    await setState('last_tracker_error', 'This build cannot run background tracking. Install a development or production build.');
    throw new Error('This build cannot run background tracking. Install a development or production build.');
  }
  try {
    await checkCurrent?.();
    const registered = await Location.hasStartedLocationUpdatesAsync(fieldTrackingConfig.locationTaskName);
    const recovery = decideNativeRecovery({ sessionId: session.id, startedAt: session.startedAt,
      captureRaw: await getState('capture_diagnostics'), attemptRaw: await getState('native_recovery'), now: Date.now(),
      registered, visible: AppState.currentState === 'active', explicit: restartNative });
    if (recovery.message) throw new Error(recovery.message);
    await checkCurrent?.();
    if (recovery.attempt) await setState('native_recovery', JSON.stringify(recovery.attempt));
    await startNativeTask(recovery.action === 'restart', checkCurrent);
    if (recovery.attempt) await setState('native_recovery', JSON.stringify({...recovery.attempt,registered:true}));
    startSyncTimer();
    // A restarted registration is waiting for a callback, not confirmed healthy.
    const recoveredState = recovery.action === 'keep' && recovery.callbackObserved ? 'tracking' : 'starting';
    await setState('tracker_state', recoveredState);
    await setState('tracking_runtime_state', recoveredState);
    await setState('last_tracker_error', '');
  } catch (error) {
    await setState('tracker_state', 'degraded');
    await setState('tracking_runtime_state', 'gps_degraded');
    await setState('last_tracker_error', error instanceof Error ? error.message : 'native_tracker_start_failed');
    throw error;
  }
}

async function startFieldTrackingInternal(
  employeeId: string,
  companyId: string,
  initialLocation?: Location.LocationObject,
  restoring = false,
  checkCurrent?: () => Promise<void>,
  restartNative = false,
  attendanceBinding?: TrackingAttendanceBinding,
): Promise<TrackingSession> {
  if (!companyId.trim()) throw new Error('Select a workspace before starting field tracking.');
  const existing = await getActiveSession();
  if (existing) {
    if (existing.employeeId !== employeeId || (existing.companyId && existing.companyId !== companyId)) {
      await stopNativeTrackingProducer();
      await completeActiveSession(new Date().toISOString(), existing.employeeId);
    } else {
      await setSessionCompanyIfMissing(existing.id, companyId);
      await restoreFieldTrackerInternal(employeeId, checkCurrent, restartNative);
      return { ...existing, companyId: existing.companyId || companyId };
    }
  }
  await setState('tracker_state', 'starting');
  await setState('tracking_runtime_state', 'starting');
  await setState('last_tracker_error', '');
  const permissions = await (restoring ? readFieldPermissions() : requestPermissions());
  if (!permissions.locationServicesEnabled) throw new Error('Turn on device location and retry.');
  if (!permissions.precisePermission) throw new Error('Precise location permission is required.');
  if (!permissions.backgroundCapable) throw new Error('This build cannot run background tracking. Install a development or production build.');
  if (permissions.backgroundCapable && !permissions.backgroundPermission) throw new Error('Choose Allow all the time for reliable background tracking.');
  await checkCurrent?.();

  const session: TrackingSession = {
    id: Crypto.randomUUID(),
    employeeId,
    companyId,
    startedAt: new Date().toISOString(),
    endedAt: null,
    status: 'active',
  };
  await createSession(session, attendanceBinding);
  try {
    // Attendance has already verified a recent, precise fix at check-in. Reuse it so
    // the live session is committed immediately instead of waiting for a second GPS lock.
    // On reload, register the native stream immediately; its first callback is
    // the evidence. Do not manufacture a point from an old attendance location.
    if (initialLocation || !restoring) await persistFieldLocation(initialLocation ?? await getInitialFix());
    await checkCurrent?.();
    if (permissions.backgroundCapable) await startNativeTask(restartNative, checkCurrent);
    else {
      installExpoGoLifecycle();
      await startForegroundWatcher();
    }
    startSyncTimer();
    await setState('tracker_state', 'tracking');
    await setState('tracking_runtime_state', 'tracking');
    await syncFieldOutbox(employeeId, true);
    // A policy-off heartbeat enqueues stopFieldTracking. Waiting for that stop
    // while holding this lifecycle queue would deadlock startup and checkout.
    void maybeSendFieldHeartbeat({ force: true }).catch(() => undefined);
    return session;
  } catch (error) {
    const stopped = await stopNativeTrackingProducer().then(() => true, () => false);
    if (stopped) await resumeAttendanceWatchdogAfterFieldTracking().catch(() => undefined);
    // Preserve the session and queued evidence for a truthful retry. Attendance
    // remains checked in; a native startup failure is not a checkout.
    await setState('tracker_state', 'degraded');
    await setState('tracking_runtime_state', 'gps_degraded');
    await setState('last_tracker_error', error instanceof Error ? error.message : 'native_tracker_start_failed');
    throw error;
  }
}

async function stopFieldTrackingInternal(employeeId?: string, captureFinalLocation = true): Promise<void> {
  const session = await getActiveSession(employeeId);
  if (!session) return;
  await setState('tracker_state', 'stopping');
  await setState('tracking_runtime_state', 'stopping');
  await stopNativeTrackingProducer();
  await waitForFieldCaptures();
  const finalLocation = captureFinalLocation
    ? await getCurrentPositionWithTimeout({ accuracy: Location.Accuracy.High }, 8_000).catch(() => null)
    : null;
  if (finalLocation) await persistFieldLocation(finalLocation);
  await waitForFieldCaptures();
  await completeActiveSession(new Date().toISOString(), session.employeeId);
  // The outbox verifies historical owners against the signed-in account.
  await syncFieldOutbox(undefined, true);
  // Final metadata uses the archived capture and original session, with no native
  // permission requests on the checkout path. Failure cannot block checkout.
  void recordDiagnosticObservation(session.id, true).then(() => syncFieldDiagnosticOutbox(true)).catch(() => undefined);
  await resumeAttendanceWatchdogAfterFieldTracking();
  await setState('tracker_state', 'stopped');
}

/** End local capture on sign-out without fabricating an attendance checkout. */
async function stopFieldTrackingForSignOutInternal(): Promise<void> {
  let stopped = false;
  try {
    await stopNativeTrackingProducer();
    stopped = true;
  } finally {
    // Remove local capture ownership even if Android cannot confirm service
    // shutdown; do not turn that failure into a healthy stopped state.
    await completeActiveSession(new Date().toISOString());
    if (stopped) {
      await setState('tracker_state', 'stopped');
      await setState('tracking_runtime_state', 'stopping');
    }
  }
}

async function stopNativeTrackingProducer(): Promise<void> {
  try {
    if (!fieldTrackingConfig.isExpoGo) {
      const started = await Location.hasStartedLocationUpdatesAsync(fieldTrackingConfig.locationTaskName);
      if (started) await Location.stopLocationUpdatesAsync(fieldTrackingConfig.locationTaskName);
      if (await Location.hasStartedLocationUpdatesAsync(fieldTrackingConfig.locationTaskName)) {
        throw new Error('Background tracking did not stop. Reopen attendance and retry.');
      }
    }
  } catch (error) {
    await Promise.all([
      setState('tracker_state', 'degraded'),
      setState('tracking_runtime_state', 'gps_degraded'),
      setState('last_tracker_error', error instanceof Error ? error.message.slice(0, 255) : 'native_tracker_stop_failed'),
    ]).catch(() => undefined);
    throw error;
  } finally {
    stopForegroundWatcher();
    stopSyncTimer();
    await waitForFieldCaptures();
  }
}

export function restoreFieldTracker(employeeId?: string): Promise<void> {
  return serializeLifecycle(() => restoreFieldTrackerInternal(employeeId));
}
export function startFieldTracking(employeeId: string, companyId: string, initialLocation?: Location.LocationObject): Promise<TrackingSession> {
  lifecycleRevision += 1;
  return serializeLifecycle(() => startFieldTrackingInternal(employeeId, companyId, initialLocation));
}
export function stopFieldTracking(employeeId?: string, captureFinalLocation = true): Promise<void> {
  lifecycleRevision += 1;
  return serializeLifecycle(async () => {
    const session = await getActiveSession();
    if (employeeId && session && session.employeeId !== employeeId) {
      if ((await getCurrentUser())?.id !== employeeId) throw new Error('tracking_account_changed');
      // Checkout must stop the producer even when historical proof is offline.
      // Keep the old segment/queue intact unless ownership is server-verified.
      await stopNativeTrackingProducer();
      const context = await getTrackingRestorationContext(employeeId);
      if ((await getCurrentUser())?.id !== employeeId || !context.aliases.includes(session.employeeId)) {
        throw new Error('tracking_identity_unverified');
      }
      await stopFieldTrackingInternal(session.employeeId, false);
      return;
    }
    await stopFieldTrackingInternal(employeeId, captureFinalLocation);
  });
}
export function stopFieldTrackingForSignOut(): Promise<void> {
  lifecycleRevision += 1;
  return serializeLifecycle(stopFieldTrackingForSignOutInternal);
}

/** A delayed geofence completion belongs to one attendance, never a new shift. */
export function stopFieldTrackingForAttendanceEnd(employeeId: string, attendanceId?: string): Promise<boolean> {
  return serializeLifecycle(async () => {
    if ((await getCurrentUser())?.id !== employeeId) throw Error('tracking_account_changed');
    const session = await getActiveSession();
    // Legacy queued receipts carry no shift binding. A committed retry may be
    // for an older shift, so never treat its receipt as authority to stop today.
    const legacyProof = attendanceId ? null : await getTrackingRestorationContext(employeeId);
    if (legacyProof) {
      if ((await getCurrentUser())?.id !== employeeId) throw Error('tracking_account_changed');
      if (legacyProof.active) return false;
      if (session && !legacyProof.aliases.includes(session.employeeId)) throw Error('tracking_identity_unverified');
    }
    if (!session) {
      if (await isCheckedIn()) {
        const proof = legacyProof || await getTrackingRestorationContext(employeeId);
        if ((await getCurrentUser())?.id !== employeeId) throw Error('tracking_account_changed');
        if (proof.active) {
          if (proof.active.id !== attendanceId) return false;
          throw Error('Checkout confirmation is pending. Retry tracking reconciliation.');
        }
      }
      lifecycleRevision += 1;
      await stopNativeTrackingProducer();
      await setState('tracker_state', 'stopped');
      return true;
    }
    const binding = await getState(`tracking_attendance:${session.id}`);
    if (attendanceId && binding && binding !== attendanceId) return false;
    if (!binding || session.employeeId !== employeeId) {
      const proof = legacyProof || await getTrackingRestorationContext(employeeId);
      if ((await getCurrentUser())?.id !== employeeId || !proof.aliases.includes(session.employeeId)) throw Error('tracking_identity_unverified');
      if (!binding && proof.active) {
        if (proof.active.id !== attendanceId) return false;
        throw Error('Checkout confirmation is pending. Retry tracking reconciliation.');
      }
    }
    lifecycleRevision += 1;
    await stopFieldTrackingInternal(session.employeeId, false);
    return true;
  });
}

/** A delayed policy response must not stop a replacement shift. */
export function stopFieldTrackingForPolicy(sessionId: string, authenticatedEmployeeId: string): Promise<void> {
  return serializeLifecycle(async () => {
    const session = await getActiveSession();
    if (session?.id !== sessionId || (await getCurrentUser())?.id !== authenticatedEmployeeId) return;
    lifecycleRevision += 1;
    await setState(`tracking_policy:${authenticatedEmployeeId}`, '0');
    await stopFieldTrackingInternal(session.employeeId, false);
  });
}

/** Reconcile a server-confirmed shift before restoring a native producer. */
export function reconcileFieldTracking(
  employeeId: string,
  activeHint?: TrackingRestorationContext['active'],
  initialLocation?: Location.LocationObject,
  options: { restartNative?: boolean; onAttendanceEnded?: () => void } = {},
): Promise<boolean> {
  const revision = ++lifecycleRevision;
  return serializeLifecycle(async () => {
    const assertCurrent = async () => {
      if (revision !== lifecycleRevision || (await getCurrentUser())?.id !== employeeId) {
        throw new Error('Tracking state changed. Reopen attendance and retry if you are still checked in.');
      }
    };
    await assertCurrent();
    const existing = await getActiveSession();
    // The caller has just confirmed checkout and no local segment needs recovery.
    // Do not turn an unrelated restoration endpoint outage into a tracking alarm.
    if (activeHint === null && !existing && !await isCheckedIn()) {
      await assertCurrent();
      options.onAttendanceEnded?.();
      await stopNativeTrackingProducer();
      await setState('tracker_state', 'stopped');
      await setState('last_tracker_error', '');
      await setState('last_restoration_error_code', '');
      return false;
    }
    if (fieldTrackingConfig.isExpoGo) {
      const message = 'Background tracking is unavailable in Expo Go. Use an installed development or production build for tracking. Saved route points are retained.';
      await stopNativeTrackingProducer();
      await setState('tracker_state', 'degraded');
      await setState('last_tracker_error', message);
      await setState('last_restoration_error_code', 'unsupported_runtime');
      throw new Error(message);
    }
    let context: TrackingRestorationContext;
    try {
      context = await getTrackingRestorationContext(employeeId);
      await assertCurrent();
      await setState('last_restoration_error_code', '');
    } catch (error) {
      await assertCurrent();
      const failure = restorationFailure(error);
      await setState('last_restoration_error_code', failure.code);
      // Offline continuation is limited to an explicitly bound, current-owner
      // session. Historical ownership is never inferred from cached names/IDs.
      const binding = existing && await getState(`tracking_attendance:${existing.id}`);
      const locallyCheckedIn = await isCheckedIn();
      let offlineActive = activeHint;
      if (offlineActive === undefined && existing && locallyCheckedIn) {
        try { offlineActive = JSON.parse(await getState(`tracking_attendance_context:${existing.id}`) || 'null'); }
        catch { offlineActive = null; }
      }
      if (!failure.canContinueOffline || !locallyCheckedIn || !existing || existing.employeeId !== employeeId || !offlineActive || offlineActive.userId !== employeeId
        || binding !== offlineActive.id || existing.companyId !== offlineActive.companyId
        || await getState(`tracking_policy:${employeeId}`) !== '1') {
        await stopNativeTrackingProducer();
        await setState('tracker_state', 'degraded');
        await setState('last_tracker_error', failure.message);
        throw new Error(failure.message);
      }
      context = { aliases: [employeeId], enabled: true, active: offlineActive };
    }
    await assertCurrent();
    if (!Array.isArray(context.aliases) || !context.aliases.includes(employeeId)
      || context.aliases.some(id => typeof id !== 'string' || !id)
      || typeof context.enabled !== 'boolean'
      || (context.active && (!context.active.id || !context.aliases.includes(context.active.userId)
        || !context.active.companyId || !Number.isFinite(Date.parse(context.active.timestamp))))) {
      throw new Error('Tracking identity or attendance could not be verified. Retry tracking.');
    }
    await setState(`tracking_policy:${employeeId}`, context.enabled ? '1' : '0');
    await assertCurrent();
    if (existing && !context.aliases.includes(existing.employeeId)) {
      await stopNativeTrackingProducer();
      throw new Error('A different account owns the local tracking session. Saved points are retained.');
    }
    if (!context.enabled || !context.active) {
      if (!context.active) options.onAttendanceEnded?.();
      if (existing) await stopFieldTrackingInternal(existing.employeeId, false);
      else {
        await stopNativeTrackingProducer();
        await setState('tracker_state', 'stopped');
      }
      return false;
    }
    const active = context.active;
    const binding = existing && await getState(`tracking_attendance:${existing.id}`);
    await assertCurrent();
    if (existing && (existing.employeeId !== employeeId || existing.companyId !== active.companyId || binding !== active.id)) {
      // Rotate the capture segment, preserving original historical IDs, points,
      // and timestamps. Completing a local segment never checks attendance out.
      await stopFieldTrackingInternal(existing.employeeId, false);
    }
    await assertCurrent();
    const actionFix = initialLocation && activeHint?.id === active.id
      && initialLocation.timestamp >= Date.parse(active.timestamp) - 5000
      && Date.now() - initialLocation.timestamp <= 30000 ? initialLocation : undefined;
    const session = await startFieldTrackingInternal(employeeId, active.companyId!, actionFix, true, assertCurrent, options.restartNative === true,
      { id: active.id, userId: employeeId, companyId: active.companyId!, timestamp: active.timestamp });
    await setState(`tracking_attendance:${session.id}`, active.id);
    await setState(`tracking_attendance_context:${session.id}`, JSON.stringify({ ...active, userId: employeeId }));
    // A checkout/sign-out requested during a native await wins. Its queued
    // operation still runs, but no healthy result is returned to the old screen.
    try { await assertCurrent(); }
    catch (error) { await stopNativeTrackingProducer(); throw error; }
    return true;
  }).catch(async (error: unknown) => {
    if (revision === lifecycleRevision && (await getCurrentUser())?.id === employeeId) {
      await setState('tracker_state', 'degraded');
      await setState('last_tracker_error', error instanceof Error ? error.message : 'Tracking interrupted. Retry tracking.');
    }
    throw error;
  });
}
