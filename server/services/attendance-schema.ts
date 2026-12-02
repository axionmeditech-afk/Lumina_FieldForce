import type { Pool } from 'mysql2/promise';

/** Additive MySQL 8 migration. Call before BEGIN; preserve existing audit data. */
export async function ensureAttendanceAuditColumns(pool: Pool): Promise<void> {
  for (const [column, definition] of [
    ['event_status', "VARCHAR(48) NOT NULL DEFAULT 'normal'"],
    ['action_source', 'VARCHAR(48) NULL'],
    ['requires_review', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['close_reason', 'VARCHAR(255) NULL'],
  ]) {
    const [rows] = await pool.query<any[]>(
      'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
      ['lff_attendance', column],
    );
    if (rows.length) continue;
    try { await pool.execute(`ALTER TABLE lff_attendance ADD COLUMN ${column} ${definition}`); }
    catch (error) { if ((error as { code?: string }).code !== 'ER_DUP_FIELDNAME') throw error; }
  }
}
