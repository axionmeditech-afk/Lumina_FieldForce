import NetInfo from '@react-native-community/netinfo';
import { getCurrentUser } from '@/lib/storage';
import { completeFieldSession, uploadFieldPoints, getMyTrackingIdentity } from '../api';
import { fieldTrackingConfig } from '../config';
import {
  acknowledgePoints,
  acknowledgeRejectedPoints,
  acknowledgeSessionEnd,
  countPendingForSession,
  getActiveSession,
  getPendingBatch,
  getPendingOwners,
  getPendingSessionEnds,
  getSession,
  pruneSyncedHistory,
  setState,
} from './database';

let running: Promise<{ uploaded: number; error: string | null }> | null = null;
let lastAttemptAt = 0;
let identityProof: { scope: string; aliases: string[]; expiresAt: number } | null = null;

export function syncFieldOutbox(employeeId?: string, force = false): Promise<{ uploaded: number; error: string | null }> {
  if (running) return running;
  const now = Date.now();
  if (!force && now - lastAttemptAt < fieldTrackingConfig.syncIntervalMs) {
    return Promise.resolve({ uploaded: 0, error: null });
  }
  lastAttemptAt = now;
  running = runSync(employeeId).finally(() => { running = null; });
  return running;
}

async function runSync(employeeId?: string): Promise<{ uploaded: number; error: string | null }> {
  let uploaded = 0;
  try {
  // Shared devices retain offline queues for previous accounts. Never select
  // those points using the currently signed-in account's credentials.
  const currentUser = await getCurrentUser();
  const scope = currentUser?.id;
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
  const network = await NetInfo.fetch();
  if (!network.isConnected || network.isInternetReachable === false) {
    await setState('tracker_state', 'offline');
    await setState('tracking_runtime_state', 'offline_buffering');
    return { uploaded: 0, error: 'offline' };
  }
    for (let index = 0; index < 8; index += 1) {
      if ((await getCurrentUser())?.id !== scope) throw new Error('tracking_account_changed');
      if (index > 0) points = await getPendingBatch(fieldTrackingConfig.maxBatchSize, owners);
      if (!points.length) break;
      const session = await getSession(points[0]!.sessionId);
      if (!session) throw new Error('local_session_missing');
      if (!(Array.isArray(owners) ? owners : [owners]).includes(session.employeeId)) throw new Error('tracking_account_changed');
      await setState('last_upload_attempt_at', new Date().toISOString());
      const data = await uploadFieldPoints(session, points, scope);
      const accepted = data.accepted.map((item) => item.pointId);
      const rejected = data.rejected.filter((item): item is { pointId: string; reason: string } => Boolean(item.pointId && item.reason));
      const requestedIds = new Set(points.map((point) => point.pointId));
      if (!Number.isFinite(Date.parse(data.committedAt))
        || [...accepted, ...rejected.map((item) => item.pointId)].some((id) => !requestedIds.has(id))) {
        throw new Error('invalid_server_acknowledgement');
      }
      if (!accepted.length && !rejected.length) throw new Error('server_acknowledged_zero_points');
      await acknowledgePoints(accepted, data.committedAt);
      await acknowledgeRejectedPoints(rejected, data.committedAt);
      uploaded += accepted.length;
      await setState('last_server_acknowledged_at', data.committedAt);
      if (accepted.length) await setState('last_successful_upload_at', data.committedAt);
    }
    for (const pending of pendingEnds) {
      if ((await getCurrentUser())?.id !== scope) throw new Error('tracking_account_changed');
      if (await countPendingForSession(pending.sessionId)) continue;
      await completeFieldSession(pending.sessionId, pending.endedAt, scope);
      await acknowledgeSessionEnd(pending.sessionId, new Date().toISOString());
    }
    await setState('last_sync_error', '');
    // last_synced_at belongs to acknowledged GPS points, not an empty poll.
    await pruneSyncedHistory(fieldTrackingConfig.maxRoutePointsOnDevice);
    // Network success does not prove native capture recovered. Only the
    // tracker/callback may replace an interrupted state with healthy tracking.
    if (!(await getActiveSession(scope))) await setState('tracker_state', 'stopped');
    return { uploaded, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'field_sync_failed';
    await setState('last_sync_error', message);
    await setState('tracking_runtime_state', 'sync_blocked');
    return { uploaded, error: message };
  }
}
