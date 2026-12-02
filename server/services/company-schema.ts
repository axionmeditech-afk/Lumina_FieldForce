import type { Pool } from 'mysql2/promise';

/** Additive compatibility for existing installations; never rewrite shift data. */
export async function ensureCompanyColumns(pool: Pool): Promise<void> {
  for (const [column, definition] of [
    ['weekend_days', "VARCHAR(255) DEFAULT '[0]'"],
    ['attendance_shift_json', 'TEXT NULL'],
  ]) {
    const [rows] = await pool.query<any[]>(
      'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
      ['lff_companies', column],
    );
    if (rows.length) continue;
    try { await pool.execute(`ALTER TABLE lff_companies ADD COLUMN ${column} ${definition}`); }
    catch (error) {
      // Another server may have completed the same additive migration.
      if ((error as { code?: string }).code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
}
