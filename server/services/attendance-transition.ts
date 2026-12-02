import type { PoolConnection } from "mysql2/promise";
import type { AttendanceRecord } from "../../lib/types";

/** Commit a workspace-change close and replacement check-in together.
 * Caller owns the attendance lock and has initialized tables before BEGIN.
 */
export async function persistAttendanceTransition(
  records: AttendanceRecord[], connection: PoolConnection,
  insert: (record: AttendanceRecord) => Promise<void>,
): Promise<void> {
  await connection.beginTransaction();
  try {
    for (const record of records) await insert(record);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}
