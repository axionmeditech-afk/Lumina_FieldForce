import { createHash } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';

type Database = Pick<Pool | PoolConnection, 'query'>;
export class AccountDisabledError extends Error {
  readonly code = 'ACCOUNT_DISABLED';
  constructor() { super('This account was deactivated by an administrator.'); }
}
const ready = new WeakMap<Pool, Promise<void>>();
/** Additive migration; run outside a business transaction. Historical identity evidence is retained. */
export async function ensureAccountControlTables(pool: Pool): Promise<void> {
  if (!ready.has(pool)) ready.set(pool, (async () => {
    await pool.execute(`CREATE TABLE IF NOT EXISTS lff_account_controls (
      user_id VARCHAR(64) PRIMARY KEY, canonical_id VARCHAR(64) NOT NULL,
      deactivated_at DATETIME(3) NOT NULL, actor_id VARCHAR(64) NOT NULL,
      KEY idx_account_control_canonical(canonical_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.execute(`CREATE TABLE IF NOT EXISTS lff_account_action_audit (
      request_id VARCHAR(64) PRIMARY KEY, action VARCHAR(32) NOT NULL,
      target_id VARCHAR(64) NOT NULL, actor_id VARCHAR(64) NOT NULL,
      details_json LONGTEXT NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY idx_account_action_target(target_id,created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  })().catch(error => { ready.delete(pool); throw error; }));
  await ready.get(pool);
}

export async function assertAccountEnabled(db: Database, ids: string[]): Promise<void> {
  if (!ids.length) throw new Error('Account identity is required.');
  const [rows] = await db.query<any[]>('SELECT user_id FROM lff_account_controls WHERE user_id IN (' + ids.map(() => '?').join(',') + ') LIMIT 1', ids);
  if (rows.length) throw new AccountDisabledError();
}

/** Indexed exact-ID lookup; never revoke a different account sharing an email. */
export async function isStoredSessionActive(db: Database, payload: { sub: string; deviceId?: string }, token: string): Promise<boolean> {
  // Independent indexed parameter lookups also support older tables with a different collation.
  const [rows] = await db.query<any[]>(`SELECT s.is_active,s.device_id,s.token_hash,
    (SELECT c.user_id FROM lff_account_controls c WHERE c.user_id=? LIMIT 1) AS deactivated
    FROM lff_auth_sessions s WHERE s.user_id=? LIMIT 1`, [payload.sub, payload.sub]);
  const row = rows[0];
  return Boolean(row && Number(row.is_active) === 1 && !row.deactivated && payload.deviceId
    && row.device_id === payload.deviceId && row.token_hash === createHash('sha256').update(token).digest('hex'));
}
