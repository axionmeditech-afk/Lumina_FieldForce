import * as Crypto from 'expo-crypto';
import type * as Location from 'expo-location';
import type { RoutePoint } from '../types';
import { classifyLocation } from './filter';
import { getActiveSession, getLastEligiblePoint, getLastPoint, getState, insertPointWithNextSequence, setActiveSessionStates } from './database';
import { deriveAdaptiveSamplingDecision } from './adaptive-sampling';
import { readCaptureDiagnostics, recordCaptureDiagnostic, recordNativeDelivery } from './capture-diagnostics';

let captureChain: Promise<RoutePoint | null> = Promise.resolve(null);
const listeners = new Set<() => void>();

export function subscribeToCapturedPoints(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function persistFieldLocation(location: Location.LocationObject, source: 'action' | 'background' | 'foreground' = 'action', expectedSessionId?: string, deliveryReceivedAt?: number): Promise<RoutePoint | null> {
  const callbackAt = deliveryReceivedAt ?? Date.now();
  const next = captureChain.then(() => persistInternal(location, callbackAt, source, expectedSessionId, deliveryReceivedAt != null)).catch((error: unknown) => {
    if (error instanceof Error && error.message === 'active_session_missing') return null;
    throw error;
  });
  captureChain = next.catch(() => null);
  return next;
}

/** Record delivery once, before processing its fixes, on the same capture queue. */
export async function recordFieldLocationDelivery(sessionId: string, receivedAt: number): Promise<void> {
  const next = captureChain.then(async () => {
    if ((await getActiveSession())?.id !== sessionId) return null;
    const diagnostics = readCaptureDiagnostics(await getState('capture_diagnostics'), sessionId);
    await setActiveSessionStates(sessionId, { capture_diagnostics: JSON.stringify(recordNativeDelivery(diagnostics, receivedAt)) });
    return null;
  });
  captureChain = next.catch(() => null);
  await next;
}

export async function waitForFieldCaptures(): Promise<void> {
  await captureChain;
}

async function persistInternal(location: Location.LocationObject, callbackAt: number, source: 'action' | 'background' | 'foreground', expectedSessionId?: string, deliveryRecorded = false): Promise<RoutePoint | null> {
  const session = await getActiveSession();
  if (!session || (expectedSessionId != null && session.id !== expectedSessionId)) return null;
  const previous = await getLastEligiblePoint(session.id);
  const classification = classifyLocation(location, previous, callbackAt);
  const diagnostics = readCaptureDiagnostics(await getState('capture_diagnostics').catch(() => null), session.id);
  let samplingProfile: string | undefined;
  const record = async (outcome: 'stored' | 'coalesced' | 'invalid' | 'storage_failed') => {
    // Diagnostics must not drop a usable fix when their own write fails.
    await setActiveSessionStates(session.id, { ...(samplingProfile ? { tracking_sampling_profile: samplingProfile } : {}), capture_diagnostics: JSON.stringify(recordCaptureDiagnostic(diagnostics, {
      source, deliveryRecorded, callbackAt, fixAt: location.timestamp, accuracy: location.coords.accuracy,
      rejectionReason: classification.rejectionReason, outcome,
    })) }).catch(() => undefined);
  };
  // Malformed coordinates/times cannot pass server validation. Do not enqueue a
  // poison point that would indefinitely block valid points in the same batch.
  if (['invalid_latitude', 'invalid_longitude', 'invalid_timestamp', 'future_timestamp'].includes(classification.rejectionReason || '')) {
    await record('invalid');
    return null;
  }
  const last = await getLastPoint(session.id);
  const sampling = deriveAdaptiveSamplingDecision(location, last, callbackAt);
  // Commit profile and diagnostics together after the durable write/decision.
  // One metadata transaction per fix; neither field gates queue persistence.
  samplingProfile = sampling.profile;
  if (!sampling.retain) {
    await record('coalesced');
    return null;
  }
  const bounded = (value: number | null, minimum: number, maximum: number) =>
    value != null && Number.isFinite(value) && value >= minimum && value <= maximum ? value : null;
  let point: RoutePoint;
  try {
    point = await insertPointWithNextSequence({
      pointId: Crypto.randomUUID(),
      sessionId: session.id,
      latitude: location.coords.latitude,
      longitude: location.coords.longitude,
      accuracy: bounded(location.coords.accuracy, 0, 10_000),
      speed: bounded(location.coords.speed, -1, 300),
      heading: bounded(location.coords.heading, -1, 360),
      battery: null,
      mocked: Boolean(location.mocked),
      capturedAt: new Date(location.timestamp).toISOString(),
      syncedAt: null,
      routeEligible: classification.routeEligible,
      rejectionReason: classification.rejectionReason,
    });
  } catch (error) {
    await record('storage_failed');
    throw error;
  }
  await record('stored');
  // A screen subscriber runs after commit; its failure cannot turn a saved fix
  // into a failed capture or prevent the other subscribers from updating.
  for (const listener of listeners) {
    try { listener(); } catch { /* The route is already durable. */ }
  }
  return point;
}
