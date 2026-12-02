import { getCurrentUser } from '@/lib/storage';
import { getMyTrackingIdentity } from '../api';
import { countPending, getActiveSession, getOldestPendingAt, getPendingOwners } from './database';

export async function readOwnedTrackingHealth(employeeId: string) {
  if ((await getCurrentUser())?.id !== employeeId) throw Error('tracking_account_changed');
  const [active, pendingOwners] = await Promise.all([getActiveSession(), getPendingOwners()]);
  let owners = [employeeId];
  if ((active && active.employeeId !== employeeId) || pendingOwners.some((id) => id !== employeeId)) {
    const proof = await getMyTrackingIdentity(employeeId);
    if (!Array.isArray(proof.aliases) || !proof.aliases.includes(employeeId)
      || proof.aliases.some((id) => typeof id !== 'string' || !id)) throw Error('tracking_identity_unverified');
    owners = proof.aliases;
  }
  if ((await getCurrentUser())?.id !== employeeId) throw Error('tracking_account_changed');
  const [pending, oldestPendingAt] = await Promise.all([countPending(owners), getOldestPendingAt(owners)]);
  if ((await getCurrentUser())?.id !== employeeId) throw Error('tracking_account_changed');
  return { session: active && owners.includes(active.employeeId) ? active : null, pending, oldestPendingAt };
}
