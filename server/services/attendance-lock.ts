import { assertAccountEnabled } from './account-controls';
import { canonicalAccountId, numericIdentityAliases, recoverAccountIdentity, type RecoveredIdentity } from "./identity-recovery";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { getMySqlPool, isMySqlStateEnabled } from "./mysql-state";

export const attendanceConnection = new AsyncLocalStorage<PoolConnection>();
export const attendanceIdentity = new AsyncLocalStorage<RecoveredIdentity>();
export async function getAttendanceIdentity(userId: string): Promise<RecoveredIdentity> {
  const current = attendanceIdentity.getStore();
  if (current?.aliases.includes(userId) || current?.aliases.includes(canonicalAccountId(userId))) return current!;
  return isMySqlStateEnabled() ? recoverAccountIdentity(await getMySqlPool(), userId)
    : { canonicalId: canonicalAccountId(userId), aliases: numericIdentityAliases(userId) };
}
const pending = new Map<string, Promise<void>>();

// Serialize a user's transitions across both simultaneous requests and server instances.
// The DB lock must be released on the same connection, including on failed writes.
export async function withAttendanceLock<T>(userId: string, work: () => Promise<T>, options?: { allowDeactivated?: boolean }): Promise<T> {
  const identity = await getAttendanceIdentity(userId);
  const lockId = identity.canonicalId;
  const previous = pending.get(lockId) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  pending.set(lockId, current);
  await previous;
  try {
    if (!isMySqlStateEnabled()) return await attendanceIdentity.run(identity, work);
    const conn = await (await getMySqlPool()).getConnection();
    const name = `attendance:${createHash("sha256").update(lockId).digest("hex").slice(0, 48)}`;
    let acquired = false;
    try {
      const [rows] = await conn.query<any[]>("SELECT GET_LOCK(?, 5) AS acquired", [name]);
      acquired = Number(rows[0]?.acquired) === 1;
      if (!acquired) throw new Error("Attendance is busy. Please retry.");
      // Identity evidence can change while waiting for another server's lock.
      // Never execute under a lock belonging to the previous canonical account.
      const lockedIdentity = await recoverAccountIdentity(conn, userId);
      if (lockedIdentity.canonicalId !== lockId) throw new Error("Account identity changed. Please reload and retry.");
      if (!options?.allowDeactivated) {
        try { await assertAccountEnabled(conn, lockedIdentity.aliases); }
        catch (error) { if ((error as { code?: string }).code !== 'ER_NO_SUCH_TABLE') throw error; }
      }
      return await attendanceIdentity.run(lockedIdentity, () => attendanceConnection.run(conn, work));
    } finally {
      if (acquired) {
        try { await conn.query("SELECT RELEASE_LOCK(?)", [name]); }
        catch { conn.destroy(); }
      }
      conn.release();
    }
  } finally {
    release();
    if (pending.get(lockId) === current) pending.delete(lockId);
  }
}
