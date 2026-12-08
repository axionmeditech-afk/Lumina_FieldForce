import { getCurrentUser } from '@/lib/storage';
import NetInfo from '@react-native-community/netinfo';
import { getMyTrackingIdentity } from '../api';
import { restorationFailure } from '../request-error';
import { countPending, getActiveSession, getOldestPendingAt, getPendingOwners } from './database';

export async function readOwnedTrackingHealth(employeeId: string) {
  if ((await getCurrentUser())?.id !== employeeId) throw Error('tracking_account_changed');
  const [active, pendingOwners] = await Promise.all([getActiveSession(), getPendingOwners()]);
  let owners = [employeeId];
  let historyPending = false;
  if ((active && active.employeeId !== employeeId) || pendingOwners.some((id) => id !== employeeId)) {
    let proof: { aliases: string[] } | undefined;
    try {
      const network = await NetInfo.fetch().catch(() => null);
      if (network?.isConnected === false || network?.isInternetReachable === false) historyPending = true;
      else proof = await getMyTrackingIdentity(employeeId);
    }
    catch (error) {
      if (!restorationFailure(error).canContinueOffline) throw error;
      // Current ID is locally authenticated. Never adopt historical/other
      // owners on an outage; show the partial scope explicitly instead.
      historyPending = true;
    }
    if (!historyPending) {
      if (!proof || !Array.isArray(proof.aliases) || !proof.aliases.includes(employeeId)
        || proof.aliases.some((id) => typeof id !== 'string' || !id)) throw Error('tracking_identity_unverified');
      owners = proof.aliases;
    }
  }
  if ((await getCurrentUser())?.id !== employeeId) throw Error('tracking_account_changed');
  const [pending, oldestPendingAt] = await Promise.all([countPending(owners), getOldestPendingAt(owners)]);
  if ((await getCurrentUser())?.id !== employeeId) throw Error('tracking_account_changed');
  return { session: active && owners.includes(active.employeeId) ? active : null, pending, oldestPendingAt, historyPending };
}
