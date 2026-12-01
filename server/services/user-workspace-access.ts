import type { Pool } from "mysql2/promise";

export type UserWorkspaceAccess = { userId: string; companyIds: string[] };
let tableReady: Promise<void> | null = null;

function parseCompanyIds(value: unknown): string[] {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return [];
    return Array.from(new Set(parsed.filter((id): id is string => typeof id === "string").map((id) => id.trim()).filter(Boolean)));
  } catch {
    return [];
  }
}

export async function ensureUserWorkspaceAccessTable(pool: Pool): Promise<void> {
  if (!tableReady) {
    tableReady = pool.execute(`CREATE TABLE IF NOT EXISTS lff_user_workspace_access (
    user_id VARCHAR(64) NOT NULL PRIMARY KEY,
    company_ids_json LONGTEXT NOT NULL,
    updated_by VARCHAR(64) NULL,
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).then(() => undefined).catch((error) => {
      tableReady = null;
      throw error;
    });
  }
  await tableReady;
}

export async function getUserWorkspaceAccess(pool: Pool, userId: string): Promise<UserWorkspaceAccess | null> {
  await ensureUserWorkspaceAccessTable(pool);
  const [rows] = await pool.query<any[]>(
    "SELECT company_ids_json FROM lff_user_workspace_access WHERE user_id = ? LIMIT 1",
    [userId],
  );
  return rows.length ? { userId, companyIds: parseCompanyIds(rows[0].company_ids_json) } : null;
}

export async function listUserWorkspaceAccess(pool: Pool): Promise<Map<string, string[]>> {
  await ensureUserWorkspaceAccessTable(pool);
  const [rows] = await pool.query<any[]>("SELECT user_id, company_ids_json FROM lff_user_workspace_access");
  return new Map(rows.map((row) => [String(row.user_id), parseCompanyIds(row.company_ids_json)]));
}

export async function saveUserWorkspaceAccess(pool: Pool, userId: string, companyIds: string[], actorId: string): Promise<void> {
  if (!userId || !companyIds.length) throw new Error("A user and at least one workspace are required.");
  await ensureUserWorkspaceAccessTable(pool);
  await pool.execute(
    `INSERT INTO lff_user_workspace_access (user_id, company_ids_json, updated_by) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE company_ids_json = VALUES(company_ids_json), updated_by = VALUES(updated_by), updated_at = NOW(3)`,
    [userId, JSON.stringify(companyIds), actorId],
  );
  const saved = await getUserWorkspaceAccess(pool, userId);
  if (!saved || saved.companyIds.length !== companyIds.length || saved.companyIds.some((id, index) => id !== companyIds[index])) {
    throw new Error("Workspace access was not retained in the database.");
  }
}

export async function deleteUserWorkspaceAccess(pool: Pool, userId: string): Promise<void> {
  if (!userId) return;
  await ensureUserWorkspaceAccessTable(pool);
  await pool.execute("DELETE FROM lff_user_workspace_access WHERE user_id = ?", [userId]);
}
