import NetInfo from '@react-native-community/netinfo';
import { getCurrentUser } from '@/lib/storage';
import { completeFieldSession, uploadFieldPoints, getMyTrackingIdentity } from '../api';
import { fieldTrackingConfig } from '../config';
import { syncFieldDiagnosticOutbox } from './diagnostic-sync';
import { uploadFailureCode, validateUploadAcknowledgement, type UploadDiagnosticEvent } from './upload-diagnostics';
import {
  acknowledgeUploadBatch,
  acknowledgeSessionEnd,
  countPendingForSession,
  getPendingBatch,
  getPendingOwners,
  getPendingSessionEnds,
  getSession,
  pruneSyncedHistory,
  setActiveSessionStates,
  recordSessionUploadDiagnostic,
} from './database';

let running: Promise<{ uploaded: number; error: string | null }> | null = null;
let lastAttemptAt = 0;
let identityProof: { scope: string; aliases: string[]; expiresAt: number } | null = null;

export function syncFieldOutbox(employeeId?: string, force = false): Promise<{ uploaded: number; error: string | null }> {
  if (running) return running;
  const now = Date.now();
  const elapsed = now - lastAttemptAt;
  if (!force && lastAttemptAt > 0 && elapsed >= 0 && elapsed < fieldTrackingConfig.syncIntervalMs) {
    return Promise.resolve({ uploaded: 0, error: null });
  }
  lastAttemptAt = now;
  running = runSync(employeeId).finally(() => { running = null; void syncFieldDiagnosticOutbox().catch(() => undefined); });
  return running;
}

async function runSync(employeeId?: string): Promise<{ uploaded: number; error: string | null }> {
  let uploaded = 0;
  let scope: string | undefined;
  let healthSessionId: string | undefined;
  let uploadOwner: { sessionId: string; employeeId: string } | null = null;
  let localAcknowledgement = false;
  const recordUpload = async (event: UploadDiagnosticEvent) => {
    if (uploadOwner) await recordSessionUploadDiagnostic(uploadOwner.sessionId, uploadOwner.employeeId, event).catch(() => undefined);
  };
  const reportHealth = async (values: Record<string, string>) => {
    // A retained historical queue is not the current shift. Presentation writes
    // must also survive logout/session rotation while an upload is in flight.
    if (scope && healthSessionId && (await getCurrentUser())?.id === scope) {
      await setActiveSessionStates(healthSessionId, values);
    }
  };
  try {
  // Shared devices retain offline queues for previous accounts. Never select
  // those points using the currently signed-in account's credentials.
  const currentUser = await getCurrentUser();
  scope = currentUser?.id;
  if (!scope || (employeeId && employeeId !== scope)) {
    return { uploaded: 0, error: 'tracking_account_changed' };
  }
  let owners: string | string[] = scope;
  let points = await getPendingBatch(fieldTrackingConfig.maxBatchSize, owners);
  let pendingEnds = await getPendingSessionEnds(owners);
  // Drain current ownership first. Historical IDs are selected only after a
  // server proof, never by local names/email or by borrowing a saved old token.
  if (!points.length && !pendingEnds.length) {
    const pendingOwners = await getPendingOwners();
    if (pendingOwners.some((owner) => owner !== scope)) {
      if (!identityProof || identityProof.scope !== scope || identityProof.expiresAt <= Date.now()) {
        const proof = await getMyTrackingIdentity(scope);
        if (!Array.isArray(proof.aliases) || !proof.aliases.includes(scope)
          || proof.aliases.some((id) => typeof id !== 'string' || !id)) throw new Error('invalid_tracking_identity_proof');
        identityProof = { scope, aliases: proof.aliases, expiresAt: Date.now() + 60_000 };
      }
      owners = identityProof.aliases.filter((id) => id === scope || pendingOwners.includes(id));
      if ((await getCurrentUser())?.id !== scope) throw new Error('tracking_account_changed');
      points = await getPendingBatch(fieldTrackingConfig.maxBatchSize, owners);
      pendingEnds = await getPendingSessionEnds(owners);
    }
  }
  if (!points.length && !pendingEnds.length) return { uploaded: 0, error: null };
  healthSessionId = points[0]?.sessionId ?? pendingEnds[0]?.sessionId;
  const network = await NetInfo.fetch();
  if (!network.isConnected || network.isInternetReachable === false) {
    if (points[0]) {
      const session = await getSession(points[0].sessionId);
      if (session && (Array.isArray(owners) ? owners : [owners]).includes(session.employeeId)) {
        uploadOwner = { sessionId: session.id, employeeId: session.employeeId };
        await recordUpload({ kind: 'offline', at: new Date().toISOString() });
      }
    }
    await reportHealth({ tracker_state: 'offline', tracking_runtime_state: 'offline_buffering' }).catch(() => undefined);
    return { uploaded: 0, error: 'offline' };
  }
    for (let index = 0; index < 8; index += 1) {
      if ((await getCurrentUser())?.id !== scope) throw new Error('tracking_account_changed');
      if (index > 0) points = await getPendingBatch(fieldTrackingConfig.maxBatchSize, owners);
      if (!points.length) break;
      const session = await getSession(points[0]!.sessionId);
      if (!session) throw new Error('local_session_missing');
      if (!(Array.isArray(owners) ? owners : [owners]).includes(session.employeeId)) throw new Error('tracking_account_changed');
      healthSessionId = session.id;
      uploadOwner = { sessionId: session.id, employeeId: session.employeeId };
      localAcknowledgement = false;
      await recordUpload({ kind: 'attempt', at: new Date().toISOString() });
      await reportHealth({ last_upload_attempt_at: new Date().toISOString() }).catch(() => undefined);
      const data = await uploadFieldPoints(session, points, scope);
      const receipt = validateUploadAcknowledgement(data, points.map(point => point.pointId));
      localAcknowledgement = true;
      const acknowledged = await acknowledgeUploadBatch(session.id, receipt.accepted, receipt.rejected, receipt.committedAt);
      uploaded += acknowledged.accepted;
      // Durable upload history belongs to the original segment, even after checkout.
      // Current-health receipts must never be overwritten by a recovered old segment.
      uploadOwner = null; localAcknowledgement = false;
      await reportHealth({ last_sync_error: '', last_server_acknowledged_at: receipt.committedAt,
        last_server_acknowledgement: JSON.stringify({ sessionId: session.id, at: receipt.committedAt }),
        ...(receipt.accepted.length ? { last_successful_upload_at: receipt.committedAt } : {}),
      }).catch(() => undefined);
    }
    for (const pending of pendingEnds) {
      healthSessionId = pending.sessionId;
      if ((await getCurrentUser())?.id !== scope) throw new Error('tracking_account_changed');
      if (await countPendingForSession(pending.sessionId)) continue;
      await completeFieldSession(pending.sessionId, pending.endedAt, scope);
      await acknowledgeSessionEnd(pending.sessionId, new Date().toISOString());
    }
    // last_synced_at belongs to acknowledged GPS points, not an empty poll.
    await pruneSyncedHistory(fieldTrackingConfig.maxRoutePointsOnDevice);
    // Network success does not prove native capture recovered. Only the
    // tracker/callback may replace an interrupted state with healthy tracking.
    return { uploaded, error: null };
  } catch (error) {
    await recordUpload({ kind: 'failed', at: new Date().toISOString(), code: uploadFailureCode(error, localAcknowledgement) });
    const message = error instanceof Error ? error.message : 'field_sync_failed';
    // Failure reporting must never turn a handled upload failure into an
    // unhandled timer rejection if SQLite itself is temporarily unavailable.
    await reportHealth({ last_sync_error: message, tracking_runtime_state: 'sync_blocked' }).catch(() => undefined);
    return { uploaded, error: message };
  }
}
