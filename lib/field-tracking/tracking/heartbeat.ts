import type * as Location from 'expo-location';
import { getCurrentUser } from '@/lib/storage';
import { getMyTrackingIdentity, sendFieldTrackingHeartbeat } from '../api';
import { fieldTrackingConfig } from '../config';
import type { RoutePoint } from '../types';
import { classifyLocation } from './filter';
import { heartbeatRuntime, validCaptureTime } from './heartbeat-health';
import { recordDiagnosticObservation } from './diagnostic-recorder';
import {
  countPendingForSession,
  getActiveSession,
  getLastPoint,
  getState,
  setActiveSessionStates,
} from './database';

let running: Promise<void> | null = null;

type HeartbeatInput = {
  sessionId?: string;
  locations?: Location.LocationObject[];
  capturedPoint?: RoutePoint | null;
  force?: boolean;
};

function finiteAccuracy(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Report liveness independently from accepted route points. A stationary phone
 * can legitimately produce no new route geometry for several minutes; this
 * heartbeat prevents supervisors from interpreting that as a dead tracker.
 */
export function maybeSendFieldHeartbeat(input: HeartbeatInput = {}): Promise<void> {
  if (running) return running;
  running = runHeartbeat(input).finally(() => { running = null; });
  return running;
}

async function runHeartbeat(input: HeartbeatInput): Promise<void> {
  const session = await getActiveSession();
  if (!session) return;
  if ((input.sessionId && input.sessionId !== session.id)
    || (input.capturedPoint && input.capturedPoint.sessionId !== session.id)) return;

  const now = Date.now();
  const [lastAttempt, previousError] = await Promise.all([
    getState('last_heartbeat_attempt_at'),
    getState('last_heartbeat_error'),
  ]);
  const lastAttemptAt = lastAttempt ? Date.parse(lastAttempt) : 0;
  const minimumInterval = previousError
    ? fieldTrackingConfig.heartbeatRetryIntervalMs
    : fieldTrackingConfig.heartbeatIntervalMs;
  const elapsed = now - lastAttemptAt;
  // Clock correction must not suppress reporting until an old future wall time.
  if (!input.force && lastAttemptAt > 0 && Number.isFinite(lastAttemptAt) && elapsed >= 0 && elapsed < minimumInterval) return;
  if (!await setActiveSessionStates(session.id, { last_heartbeat_attempt_at: new Date(now).toISOString() })) return;

  const currentUser = await getCurrentUser();
  if (!currentUser) return;
  // Old local sessions retain their original owner. Verify the alias before
  // reading/sending their fix metadata with the current account's token.
  try {
    if (session.employeeId !== currentUser.id) {
      const proof = await getMyTrackingIdentity(currentUser.id);
      if (!proof.aliases.includes(currentUser.id) || !proof.aliases.includes(session.employeeId)) throw Error('tracking_account_changed');
    }
    if ((await getCurrentUser())?.id !== currentUser.id) throw Error('tracking_account_changed');
  } catch {
    await setActiveSessionStates(session.id, { last_heartbeat_error: 'tracking_identity_unverified' });
    return;
  }

  const latestLocation = input.locations?.at(-1) ?? null;
  const latestPoint = input.capturedPoint ?? await getLastPoint(session.id);
  const accuracy = finiteAccuracy(latestLocation?.coords.accuracy ?? latestPoint?.accuracy);
  const rawSpeed = latestLocation?.coords.speed ?? latestPoint?.speed;
  const speed = typeof rawSpeed === 'number' && Number.isFinite(rawSpeed) ? rawSpeed : null;
  const capturedAt = latestLocation
    ? validCaptureTime(latestLocation.timestamp, now)
    : latestPoint?.capturedAt ?? null;
  const pendingPoints = await countPendingForSession(session.id);
  const trackerError = ((await getState('last_tracker_error')) || null)?.slice(0, 255) ?? null;
  // Capture classification includes the previous route anchor. Reclassifying
  // against null would turn a known impossible jump into a healthy heartbeat.
  const matchingPoint = latestLocation && latestPoint
    && Date.parse(latestPoint.capturedAt) === latestLocation.timestamp ? latestPoint : null;
  const runtimeState = heartbeatRuntime({
    capturedAt, accuracy, speed, trackerError, now,
    rejectionReason: matchingPoint?.rejectionReason
      ?? (latestLocation ? classifyLocation(latestLocation, null, now).rejectionReason : latestPoint?.rejectionReason ?? null),
    previousState: await getState('tracking_runtime_state'),
    maxAgeMs: fieldTrackingConfig.trackingGapCriticalMs, accuracyLimitM: fieldTrackingConfig.routeAccuracyLimitM,
  });
  const storedProfile = await getState('tracking_sampling_profile');
  const observation = recordDiagnosticObservation(session.id, false, currentUser.id).catch(() => undefined);
  const samplingProfile = storedProfile === 'navigation' || storedProfile === 'moving'
    || storedProfile === 'stationary' || storedProfile === 'degraded'
    ? storedProfile
    : runtimeState === 'stationary' ? 'stationary' : runtimeState === 'gps_degraded' ? 'degraded' : 'moving';

  try {
    const response = await sendFieldTrackingHeartbeat({
      sessionId: session.id,
      employeeId: session.employeeId,
      companyId: session.companyId,
      runtimeState,
      pendingPoints,
      lastCapturedAt: capturedAt,
      accuracy,
      lastError: trackerError,
      samplingProfile,
    }, currentUser.id);
    // A delayed response belongs to the session that sent it. It must not
    // stop a newer shift or overwrite that shift's runtime/receipt state.
    if ((await getCurrentUser())?.id !== currentUser.id || (await getActiveSession())?.id !== session.id) return;
    if (response.trackingEnabled === false) {
      const { stopFieldTrackingForPolicy } = await import('./tracker');
      await stopFieldTrackingForPolicy(session.id, currentUser.id);
      return;
    }
    await setActiveSessionStates(session.id, {
      last_heartbeat_sent_at: response.receivedAt,
      last_heartbeat_receipt: JSON.stringify({ sessionId: session.id, at: response.receivedAt }),
      last_heartbeat_error: '', tracking_runtime_state: runtimeState,
    });
  } catch (error) {
    if ((await getCurrentUser())?.id !== currentUser.id || (await getActiveSession())?.id !== session.id) return;
    const message = error instanceof Error ? error.message : 'tracking_heartbeat_failed';
    await setActiveSessionStates(session.id, { last_heartbeat_error: message, tracking_runtime_state: 'sync_blocked' });
  } finally {
    // A task must await the local observation before reporting completion to
    // Android. Platform probes are bounded and never delay the heartbeat request.
    await observation;
  }
}
