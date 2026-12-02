import { recoverAccountIdentity } from "./identity-recovery";
import { readRecoveredPolicy, projectRecoveredPolicies } from "./recovered-policy";
import type { Pool } from "mysql2/promise";

let tableReady: Promise<void> | null = null;


export async function ensureTrackingPolicyTable(pool: Pool): Promise<void> {
  if (!tableReady) {
    tableReady = pool.execute(`CREATE TABLE IF NOT EXISTS lff_tracking_policy (
      user_id VARCHAR(64) NOT NULL PRIMARY KEY,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      updated_by VARCHAR(64) NULL,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).then(() => undefined).catch((error) => {
      tableReady = null;
      throw error;
    });
  }
  await tableReady;
}

/** All roles are eligible; the administrator may explicitly disable an account. */
export async function isTrackingEnabled(pool: Pool, userId: string): Promise<boolean> {
  await ensureTrackingPolicyTable(pool);
  return readRecoveredPolicy(pool, "lff_tracking_policy", userId, true);
}

export async function listTrackingPolicies(pool: Pool): Promise<Record<string, boolean>> {
  await ensureTrackingPolicyTable(pool);
  const [rows] = await pool.execute<any[]>("SELECT user_id, enabled, updated_at FROM lff_tracking_policy");
  return projectRecoveredPolicies(pool, rows);
}

export async function saveTrackingPolicy(pool: Pool, userId: string, enabled: boolean, actorId: string): Promise<boolean> {
  await ensureTrackingPolicyTable(pool);
  const { canonicalId } = await recoverAccountIdentity(pool, userId);
  await pool.execute(
    `INSERT INTO lff_tracking_policy (user_id, enabled, updated_by) VALUES (?,?,?)
     ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), updated_by=VALUES(updated_by), updated_at=NOW(3)`,
    [canonicalId, enabled ? 1 : 0, actorId],
  );
  const saved = await isTrackingEnabled(pool, userId);
  if (saved !== enabled) throw new Error("Tracking setting was not retained in the database.");
  return saved;
}
