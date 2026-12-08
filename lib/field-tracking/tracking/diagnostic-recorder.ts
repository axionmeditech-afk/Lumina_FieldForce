import * as Location from 'expo-location';
import { getCurrentUser } from '@/lib/storage';
import { getMyTrackingIdentity } from '../api';
import { fieldTrackingConfig } from '../config';
import { diagnosticSampleSchema, type DiagnosticSample } from '../diagnostic-history';
import { getActiveSession, getSession, getDatabase, getState } from './database';
import { makeCaptureArchive, readCaptureArchive } from './capture-archive';
import { readUploadDiagnostics } from './upload-diagnostics';
import { insertDiagnosticSample, isDiagnosticSampleDue } from './diagnostic-database';

async function observePlatform<T>(read: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve().then(read).catch(() => null),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2000); })]);
  } finally { if (timer) clearTimeout(timer); }
}

/** Observations only when JS runs; no timer or promise of execution while terminated. */
export async function recordDiagnosticObservation(sessionId: string, force = false, verifiedActorId?: string): Promise<void> {
  const session = force ? await getSession(sessionId) : await getActiveSession();
  const actorId = (await getCurrentUser())?.id;
  // A heartbeat may already have verified an original owner against the current
  // account. Retain the original owner in metadata; never relabel old sessions.
  if (!session || session.id !== sessionId || !actorId) return;
  if (actorId !== session.employeeId && actorId !== verifiedActorId) {
    if (!force) return;
    try { const proof = await getMyTrackingIdentity(actorId);
      if (!proof.aliases.includes(actorId) || !proof.aliases.includes(session.employeeId)) return;
    } catch { return; }
    if ((await getCurrentUser())?.id !== actorId) return;
  }
  if (!force && !await isDiagnosticSampleDue(sessionId)) return;
  const observedAt = new Date().toISOString(), db = await getDatabase();
  const [raw, uploadRaw, bindingRaw, pending, foreground, background, services, registered, archived, heartbeatRaw] = await Promise.all([
    getState('capture_diagnostics'), getState('upload_diagnostics:' + sessionId), getState('tracking_attendance_context:' + sessionId),
    db.getFirstAsync<{ n: number; oldest: string | null }>('SELECT COUNT(*) AS n, MIN(captured_at) AS oldest FROM location_points WHERE session_id=? AND synced_at IS NULL', sessionId),
    force ? null : observePlatform(() => Location.getForegroundPermissionsAsync()), force ? null : observePlatform(() => Location.getBackgroundPermissionsAsync()),
    force ? null : observePlatform(() => Location.hasServicesEnabledAsync()), force ? null : observePlatform(() => Location.hasStartedLocationUpdatesAsync(fieldTrackingConfig.locationTaskName)),
    force ? getState('capture_archive:' + sessionId) : null,
    getState('last_heartbeat_receipt'),
  ]);
  if ((await getCurrentUser())?.id !== actorId) return;
  const capture = makeCaptureArchive(raw, sessionId, observedAt)?.capture ?? (archived ? readCaptureArchive(archived, sessionId)?.capture : null), upload = readUploadDiagnostics(uploadRaw, sessionId);
  let attendanceStartedAt: string | null = null;
  let heartbeatAt: string | null = null;
  try { const receipt = JSON.parse(heartbeatRaw || 'null'); if (receipt?.sessionId === sessionId && Number.isFinite(Date.parse(receipt.at))) heartbeatAt = new Date(receipt.at).toISOString(); } catch { /* No matching receipt is unknown. */ }
  try { const binding = JSON.parse(bindingRaw || 'null'); if (binding?.userId === session.employeeId && binding.companyId === session.companyId && Number.isFinite(Date.parse(binding.timestamp))) attendanceStartedAt = new Date(binding.timestamp).toISOString(); } catch { /* Unknown binding stays unknown. */ }
  const rejection = capture?.lastRejectedReason;
  const acceptedReasons = ['weak_accuracy','missing_accuracy','invalid_accuracy','invalid_latitude','invalid_longitude','invalid_timestamp',
    'future_timestamp','out_of_order_timestamp','mock_location','reported_speed_impossible','impossible_jump','stationary_noise'];
  const sample: DiagnosticSample = diagnosticSampleSchema.parse({
    id: sessionId + ':' + Date.parse(observedAt) + (force ? ':final' : ':sample'), sessionId, employeeId: session.employeeId, companyId: session.companyId,
    observedAt, sessionStartedAt: session.startedAt, attendanceStartedAt, heartbeatAt, localRetentionDropped: 0,
    capture: capture ? { deliveries: capture.deliveryCount, fixes: capture.callbacks, stored: capture.stored, accepted: capture.accepted,
      rejected: capture.rejected, storageFailures: capture.storageFailures, lastCallbackAt: capture.lastCallbackAt,
      lastAcceptedAt: capture.lastAcceptedAt, firstAcceptedAt: capture.firstAcceptedAt, lastRejectedAt: capture.lastRejectedAt,
      rejection: rejection ? acceptedReasons.includes(rejection) ? rejection : 'other' : null,
      accuracy: capture.lastRejectedAccuracy != null && capture.lastRejectedAccuracy >= 0 && capture.lastRejectedAccuracy <= 10000 ? capture.lastRejectedAccuracy : null } : null,
    pendingPoints: pending?.n ?? 0, oldestPendingAt: pending?.oldest ?? null,
    upload: upload ? { attempts: upload.attempts, failures: upload.failures, lastAttemptAt: upload.lastAttemptAt, lastFailureAt: upload.lastFailureAt,
      lastAcknowledgedAt: upload.lastAcknowledgedAt, lastOutcome: upload.lastOutcome, failureCode: upload.lastFailureCode } : null,
    environment: { registration: registered == null ? 'unknown' : registered ? 'registered' : 'stopped',
      foreground: foreground == null ? 'unknown' : !foreground.granted ? 'denied' : foreground.android?.accuracy === 'coarse' ? 'approximate' : foreground.android?.accuracy === 'fine' ? 'precise' : 'unknown',
      background: background == null ? 'unknown' : background.granted ? 'granted' : 'denied', services: services == null ? 'unknown' : services ? 'enabled' : 'disabled',
      foregroundService: 'unobserved', batteryOptimization: 'unobserved' },
  });
  await insertDiagnosticSample(sample, force);
}
