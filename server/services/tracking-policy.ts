import type { Pool } from "mysql2/promise";

let tableReady: Promise<void> | null = null;

function policyKey(userId: string): string {
  const match = /^dolibarr_(\d+)$/i.exec(userId.trim());
  return match ? match[1] : userId.trim();
}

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
  const [rows] = await pool.execute<any[]>("SELECT enabled FROM lff_tracking_policy WHERE user_id=? LIMIT 1", [policyKey(userId)]);
  return rows.length ? Number(rows[0].enabled) === 1 : true;
}

export async function listTrackingPolicies(pool: Pool): Promise<Record<string, boolean>> {
  await ensureTrackingPolicyTable(pool);
  const [rows] = await pool.execute<any[]>("SELECT user_id, enabled FROM lff_tracking_policy");
  const policies: Record<string, boolean> = {};
  for (const row of rows) {
    const id = String(row.user_id);
    policies[id] = Number(row.enabled) === 1;
    if (/^\d+$/.test(id)) policies[`dolibarr_${id}`] = policies[id];
  }
  return policies;
}

export async function saveTrackingPolicy(pool: Pool, userId: string, enabled: boolean, actorId: string): Promise<boolean> {
  await ensureTrackingPolicyTable(pool);
  await pool.execute(
    `INSERT INTO lff_tracking_policy (user_id, enabled, updated_by) VALUES (?,?,?)
     ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), updated_by=VALUES(updated_by), updated_at=NOW(3)`,
    [policyKey(userId), enabled ? 1 : 0, actorId],
  );
  const saved = await isTrackingEnabled(pool, userId);
  if (saved !== enabled) throw new Error("Tracking setting was not retained in the database.");
  return saved;
}
