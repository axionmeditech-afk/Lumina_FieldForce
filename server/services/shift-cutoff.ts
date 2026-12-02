import { createHash } from 'node:crypto';
import type { AttendanceRecord } from '../../lib/types';
import { normalizeWorkspaceShift, shiftWindow, type ResolvedAttendanceShift } from './attendance-shifts';
import type { PoolConnection } from 'mysql2/promise';

type CutoffDependencies = {
  withLock: <T>(userId: string, work: () => Promise<T>) => Promise<T>;
  enabled: (userId: string) => Promise<boolean>;
  findActive: (userId: string) => Promise<AttendanceRecord | null>;
  insert: (record: AttendanceRecord) => Promise<void>;
  broadcast: (record: AttendanceRecord) => void;
  now?: () => Date;
  withCurrentSchedule?: <T>(work: () => Promise<T>) => Promise<T | null>;
};

/** Cutoff and employee checkout share the canonical attendance lock. */
export async function closeAttendanceAtShiftCutoff(
  deps: CutoffDependencies, shift: ResolvedAttendanceShift, date: string, cutoff: Date, activeId: string,
): Promise<AttendanceRecord | null> {
  const close = async () => {
    const now = deps.now?.() || new Date();
    if (!Number.isFinite(cutoff.getTime()) || cutoff > now || !shift.active || !await deps.enabled(shift.userId)) return null;
    const active = await deps.findActive(shift.userId);
    if (!active || active.id !== activeId || active.companyId !== shift.companyId
      || !Number.isFinite(Date.parse(active.timestamp)) || Date.parse(active.timestamp) > cutoff.getTime()) return null;
    const timestamp = cutoff.toISOString();
    const reason = `Missing employee checkout. Shift cutoff ${timestamp}; closed by server at ${now.toISOString()}.`;
    const record: AttendanceRecord = {
      id: createHash('sha256').update(`shift-auto-close:${active.id}:${date}`).digest('hex'),
      userId: active.userId, userName: active.userName, companyId: active.companyId,
      type: 'checkout', timestamp, timestampServer: now.toISOString(),
      location: active.location, geofenceId: active.geofenceId, geofenceName: active.geofenceName,
      deviceId: active.deviceId, isInsideGeofence: false, source: 'manual', notes: reason,
      approvalStatus: 'pending', eventStatus: 'auto_closed_needs_review', actionSource: 'shift_cutoff',
      requiresReview: true, closeReason: reason,
    };
    await deps.insert(record);
    return record;
  };
  const record = await deps.withLock(shift.userId, () => deps.withCurrentSchedule ? deps.withCurrentSchedule(close) : close());
  if (record) try { deps.broadcast(record); } catch { /* Already durable. */ }
  return record;
}

/** Company UPDATE/DELETE and cutoff share an InnoDB row lock through commit. */
export async function withCurrentWorkspaceSchedule<T>(conn: PoolConnection, shift: ResolvedAttendanceShift,
  date: string, expectedCutoff: Date, work: () => Promise<T>): Promise<T | null> {
  await conn.beginTransaction();
  try {
    const [rows] = await conn.query<any[]>('SELECT attendance_shift_json FROM lff_companies WHERE id=? FOR UPDATE',[shift.companyId]);
    let settings: unknown;
    try { settings = JSON.parse(rows[0]?.attendance_shift_json || 'null'); } catch { settings = null; }
    const current = { ...shift,...normalizeWorkspaceShift(settings) };
    const day = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (!rows.length || !current.active || !current.workingDays.includes(day)
      || shiftWindow(current,date).cutoff.getTime() !== expectedCutoff.getTime()) {
      await conn.rollback(); return null;
    }
    const result = await work();
    await conn.commit(); return result;
  } catch (error) { await conn.rollback(); throw error; }
}
