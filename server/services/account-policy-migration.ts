import type { Pool, PoolConnection } from 'mysql2/promise';
import { ensureTrackingPolicyTable } from './tracking-policy';
import { ensureAutoCheckoutPolicyTable } from './auto-checkout-policy';
import { ensureUserWorkspaceAccessTable } from './user-workspace-access';
import { canonicalAccountId, numericIdentityAliases, recoverAccountIdentity } from './identity-recovery';

export function verifyMigrationDecision(rows: any[], canonicalId: string, value: string): void {
  if (!rows.length || rows.some((row) => row.user_id === canonicalId)) return;
  const times = rows.map((row) => row.updated_at instanceof Date ? +row.updated_at : Date.parse(String(row.updated_at || '')));
  const latest = times.every(Number.isFinite) ? Math.max(...times) : null;
  const decisions = rows.filter((_row, index) => latest === null || times[index] === latest).map((row) => {
    if (value === 'enabled') {
      if (![0, 1].includes(Number(row[value]))) throw Error('Invalid historical policy. Review Account & Access.');
      return String(Number(row[value]));
    }
    const parsed = typeof row[value] === 'string' ? JSON.parse(row[value]) : row[value];
    if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string' || !id.trim())) throw Error('Invalid historical workspace access. Review Account & Access.');
    return JSON.stringify([...new Set(parsed.map((id: string) => id.trim()))]);
  });
  if (new Set(decisions).size > 1) throw Error('Historical admin decisions conflict. Review and save Account & Access before retrying account creation.');
}

/** Copy saved admin decisions after a verified full-email identity transition.
 * Existing canonical decisions win; legacy records remain available for audit.
 */
export async function ensureAccountPolicyTables(pool:Pool):Promise<void> {
  await Promise.all([ensureTrackingPolicyTable(pool as Pool), ensureAutoCheckoutPolicyTable(pool as Pool), ensureUserWorkspaceAccessTable(pool as Pool)]);
}

export async function migrateAccountPolicies(pool: Pool | PoolConnection, canonicalId: string, email: string, previousId: string, options?:{inTransaction:boolean}): Promise<void> {
  if (!canonicalId || !email) return;
  if (!options?.inTransaction) await ensureAccountPolicyTables(pool as Pool);
  const borrowed = !('getConnection' in pool);
  if (options?.inTransaction && !borrowed) throw Error('Policy migration requires the owning transaction connection.');
  const connection = borrowed ? pool as PoolConnection : await (pool as Pool).getConnection();
  try {
    if (!options?.inTransaction) await connection.beginTransaction();
    const identity = await recoverAccountIdentity(connection, canonicalId);
    if (identity.canonicalId !== canonicalId) throw Error('Account identity changed during policy migration. Administrator review is required.');
    const aliases = identity.aliases.filter((id) => id !== canonicalId);
    const previous = canonicalAccountId(previousId);
    if (previous && previous !== canonicalId && !aliases.includes(previous)) {
      const previousAliases = numericIdentityAliases(previous);
      for (const table of ['lff_tracking_policy', 'lff_auto_checkout_policy', 'lff_user_workspace_access']) {
        const [unverified] = await connection.query<any[]>(`SELECT user_id FROM ${table} WHERE user_id IN (${previousAliases.map(() => '?').join(',')}) LIMIT 1`, previousAliases);
        if (unverified.length) throw Error('Previous account policy ownership cannot be verified. Administrator review is required.');
      }
    }
    if (aliases.length) {
      for (const [table, value] of [
        ['lff_tracking_policy', 'enabled'], ['lff_auto_checkout_policy', 'enabled'],
        ['lff_user_workspace_access', 'company_ids_json'],
      ]) {
        const [decisions] = await connection.query<any[]>(
          `SELECT user_id, ${value}, updated_at FROM ${table} WHERE user_id IN (${[canonicalId, ...aliases].map(() => '?').join(',')}) FOR UPDATE`,
          [canonicalId, ...aliases],
        );
        verifyMigrationDecision(decisions, canonicalId, value);
        await connection.execute(
          `INSERT INTO ${table} (user_id, ${value}, updated_by, updated_at)
           SELECT ?, ${value}, updated_by, updated_at FROM ${table} AS legacy_policy
           WHERE user_id IN (${aliases.map(() => '?').join(',')})
           ORDER BY updated_at DESC, user_id ASC LIMIT 1
           ON DUPLICATE KEY UPDATE user_id=${table}.user_id`,
          [canonicalId, ...aliases],
        );
      }
    }
    if (!options?.inTransaction) await connection.commit();
  } catch (error) {
    if (!options?.inTransaction) await connection.rollback();
    throw error;
  } finally { if (!borrowed) connection.release(); }
}
