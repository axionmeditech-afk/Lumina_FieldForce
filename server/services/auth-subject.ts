import type { Pool, PoolConnection } from 'mysql2/promise';
import { canonicalAccountId, IdentityRecoveryError, recoverAccountIdentity } from './identity-recovery';

/** Email selects a candidate, never the authenticated owner. */
export function isDirectAuthSubject(subject: string | undefined, candidate: string | undefined): boolean {
  return Boolean(subject?.trim() && candidate?.trim() && canonicalAccountId(subject) === canonicalAccountId(candidate));
}

export async function assertAuthSubject(
  subject: string | undefined, candidate: string | undefined,
  db?: Pick<Pool | PoolConnection, 'query'>,
): Promise<void> {
  if (isDirectAuthSubject(subject, candidate)) return;
  if (subject && candidate && db) {
    const owner = await recoverAccountIdentity(db, subject);
    const selected = await recoverAccountIdentity(db, candidate);
    if (owner.canonicalId === selected.canonicalId && owner.aliases.includes(candidate)
      && selected.aliases.includes(subject)) return;
  }
  throw new IdentityRecoveryError('The signed-in account no longer matches this profile. Administrator review is required.');
}
