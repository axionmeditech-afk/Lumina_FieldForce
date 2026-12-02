import { reminderOwner, shiftReminderKey } from "../../lib/shift-reminder-key";
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolConnection } from "mysql2/promise";
import type { AttendanceRecord, AttendanceShift, WorkspaceShiftSettings } from "@/lib/types";
import { sendPushToUsers } from "./push-notifications";

export type ResolvedAttendanceShift = AttendanceShift & { identityAliases?: string[] };
const aliasesForShift = (shift: ResolvedAttendanceShift) => {
  const owner = reminderOwner(shift.userId);
  return [...new Set([owner, ...(shift.identityAliases || []), ...(/^\d+$/.test(owner) ? ["dolibarr_" + owner] : [])])];
};

const IST_OFFSET_MS = 330 * 60_000;
const CHECK_INTERVAL_MS = 60_000;
let tablesReady: Promise<void> | null = null;

export function normalizeWorkspaceShift(value: unknown): WorkspaceShiftSettings {
  const input = value && typeof value === "object" ? value as Partial<WorkspaceShiftSettings> : {};
  const time = (candidate: unknown, fallback: string) => typeof candidate === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(candidate) ? candidate : fallback;
  const number = (candidate: unknown, fallback: number, min: number, max: number) => Number.isInteger(candidate) && Number(candidate) >= min && Number(candidate) <= max ? Number(candidate) : fallback;
  const days = Array.isArray(input.workingDays) ? [...new Set(input.workingDays.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))] : [1, 2, 3, 4, 5, 6];
  return {
    // Existing workspaces remain opt-in until an admin saves their schedule.
    active: input.active === true,
    startTime: time(input.startTime, "09:00"), endTime: time(input.endTime, "18:00"),
    workingDays: days.length ? days : [1, 2, 3, 4, 5, 6],
    checkInReminderMinutes: number(input.checkInReminderMinutes, 15, 10, 60),
    checkoutReminderMinutes: number(input.checkoutReminderMinutes, 10, 1, 60),
    autoCloseMinutes: number(input.autoCloseMinutes, 120, 30, 720),
  };
}

export function workspaceShiftForUser(companyId: string, userId: string, userName: string, settings: WorkspaceShiftSettings): AttendanceShift {
  return { companyId, userId, userName, timezone: "Asia/Kolkata", ...normalizeWorkspaceShift(settings) };
}

export async function ensureAttendanceShiftTables(pool: Pool): Promise<void> {
  if (!tablesReady) {
    tablesReady = (async () => {
      // Legacy per-user shift rows are deliberately left in place for audit,
      // but are no longer read or written by the application.
      await pool.execute(`CREATE TABLE IF NOT EXISTS lff_attendance_shift_events (
        id VARCHAR(64) NOT NULL,
        company_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        event_date DATE NOT NULL,
        event_kind VARCHAR(48) NOT NULL,
        details LONGTEXT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        sent_at DATETIME(3) NULL,
        last_attempt_at DATETIME(3) NULL,
        attempt_count INT NOT NULL DEFAULT 0,
        cancelled_at DATETIME(3) NULL,
        claim_token VARCHAR(64) NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_lff_shift_event_once (company_id, user_id, event_date, event_kind)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      for (const [column, definition] of [
        ['sent_at', 'DATETIME(3) NULL'], ['last_attempt_at', 'DATETIME(3) NULL'], ['attempt_count', 'INT NOT NULL DEFAULT 0'],
        ['cancelled_at','DATETIME(3) NULL'], ['claim_token','VARCHAR(64) NULL'],
      ]) {
        const [columns] = await pool.query<any[]>(
          'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
          ['lff_attendance_shift_events', column],
        );
        if (columns.length) continue;
        try { await pool.execute(`ALTER TABLE lff_attendance_shift_events ADD COLUMN ${column} ${definition}`); }
        catch (error) { if ((error as { code?: string }).code !== 'ER_DUP_FIELDNAME') throw error; }
      }
    })().catch((error) => {
      tablesReady = null;
      throw error;
    });
  }
  return tablesReady;
}

function minutes(value: string): number {
  const [hour, minute] = value.slice(0, 5).split(":").map(Number);
  return hour * 60 + minute;
}

export function shiftWindow(shift: ResolvedAttendanceShift, date: string) {
  const midnight = Date.parse(`${date}T00:00:00+05:30`);
  const start = new Date(midnight + minutes(shift.startTime) * 60_000);
  const end = new Date(midnight + (minutes(shift.endTime) + (minutes(shift.endTime) <= minutes(shift.startTime) ? 1440 : 0)) * 60_000);
  return {
    start,
    end,
    checkInReminder: new Date(start.getTime() + shift.checkInReminderMinutes * 60_000),
    checkoutReminder: new Date(end.getTime() + shift.checkoutReminderMinutes * 60_000),
    cutoff: new Date(end.getTime() + shift.autoCloseMinutes * 60_000),
  };
}

async function queueEvent(pool: Pool | PoolConnection, shift: ResolvedAttendanceShift, date: string, kind: string, details: object): Promise<void> {
  const userId = reminderOwner(shift.userId);
  const aliases = aliasesForShift(shift);
  // Preserve the prior event identity across upgrades; new writes use one
  // canonical ID so concurrent current-version schedulers share the unique key.
  const [existing] = await pool.query<any[]>(
    "SELECT id FROM lff_attendance_shift_events WHERE company_id=? AND user_id IN (" + aliases.map(() => "?").join(",") + ") AND event_date=? AND event_kind=? LIMIT 1",
    [shift.companyId, ...aliases, date, kind],
  );
  if (existing.length) {
    // Cancellation is not successful delivery. A later valid schedule can
    // revive an unsent event without sending a second accepted reminder.
    await pool.execute('UPDATE lff_attendance_shift_events SET cancelled_at=NULL,claim_token=NULL,last_attempt_at=NULL,details=? WHERE id=? AND sent_at IS NULL AND cancelled_at IS NOT NULL',[JSON.stringify(details),existing[0].id]);
    return;
  }
  const id = createHash("sha256").update(`${shift.companyId}:${userId}:${date}:${kind}`).digest("hex");
  await pool.execute(
    "INSERT IGNORE INTO lff_attendance_shift_events (id,company_id,user_id,event_date,event_kind,details) VALUES (?,?,?,?,?,?)",
    [id, shift.companyId, userId, date, kind, JSON.stringify(details)],
  );
}

async function cancelQueuedEvent(pool: Pool, shift: ResolvedAttendanceShift, date: string, kind: string): Promise<void> {
  const aliases = aliasesForShift(shift);
  await pool.execute(
    "UPDATE lff_attendance_shift_events SET cancelled_at=NOW(3),claim_token=NULL WHERE company_id=? AND user_id IN (" + aliases.map(() => "?").join(",") + ") AND event_date=? AND event_kind=? AND sent_at IS NULL",
    [shift.companyId, ...aliases, date, kind],
  );
}

/** Use the attendance transaction's connection to survive exit after cutoff commit. */
export async function queueShiftAutoCloseEvent(pool: Pool | PoolConnection, shift: ResolvedAttendanceShift, date: string,
  cutoff: Date, activeId: string): Promise<void> {
  await queueEvent(pool,shift,date,'auto_close',{ activeAttendanceId:activeId,cutoffAt:cutoff.toISOString(),closedAt:new Date().toISOString(),reason:'shift_cutoff',
    notification:{ title:'Shift auto-closed - review needed',body:'Your shift closed at the configured cutoff because no checkout was received. Open Attendance to review it.',expiresAt:new Date(cutoff.getTime()+24*60*60_000).toISOString() } });
}

async function getDayState(pool: Pool, shift: ResolvedAttendanceShift, window: ReturnType<typeof shiftWindow>) {
  const start = new Date(window.start.getTime() - 3 * 60 * 60_000).toISOString().slice(0, 19).replace("T", " ");
  const end = window.cutoff.toISOString().slice(0, 19).replace("T", " ");
  const aliases = aliasesForShift(shift);
  const [rows] = await pool.query<any[]>(
    "SELECT id, type, timestamp FROM lff_attendance WHERE user_id IN (" + aliases.map(() => "?").join(",") + ") AND company_id=? AND timestamp BETWEEN ? AND ? ORDER BY timestamp ASC, type ASC",
    [...aliases, shift.companyId, start, end],
  );
  let active: any = null;
  for (const row of rows) {
    if (row.type === "checkin") active = row;
    else if (row.type === "checkout") active = null;
  }
  return { hasCheckIn: rows.some((row) => row.type === "checkin"), active };
}

async function deliverPendingReminders(pool: Pool, now: Date, resolveWorkspaceShifts: () => Promise<ResolvedAttendanceShift[]>): Promise<void> {
  const [rows] = await pool.query<any[]>(
    `SELECT id, company_id, user_id, event_kind, DATE_FORMAT(event_date, '%Y-%m-%d') AS event_date, details FROM lff_attendance_shift_events
     WHERE sent_at IS NULL AND cancelled_at IS NULL AND event_kind IN ('checkin_reminder','checkout_reminder','auto_close')
       AND (last_attempt_at IS NULL OR last_attempt_at < DATE_SUB(NOW(3), INTERVAL 2 MINUTE))
     ORDER BY created_at ASC LIMIT 100`,
  );
  // Queue entries may predate an admin edit, reassignment or attendance action.
  // Resolve once for this batch, independently of the scheduler's earlier scan.
  const currentShifts = rows.some(row => row.event_kind !== 'auto_close') ? await resolveWorkspaceShifts() : [];
  for (const row of rows) {
    let details: any = {};
    try { details = JSON.parse(String(row.details || "{}")); } catch { /* malformed event expires below */ }
    let notice = details.notification;
    let eligible = true;
    const kind = String(row.event_kind);
    if (kind !== 'auto_close') {
      const date = row.event_date instanceof Date ? row.event_date.toISOString().slice(0,10) : String(row.event_date).slice(0,10);
      const shift = currentShifts.find(candidate => candidate.companyId === String(row.company_id)
        && aliasesForShift(candidate).includes(String(row.user_id)));
      eligible = !!shift?.active && !!shift.workingDays.includes(new Date(`${date}T00:00:00Z`).getUTCDay());
      if (eligible && shift) {
        const window = shiftWindow(shift,date);
        const state = await getDayState(pool,shift,window);
        if (kind === 'checkin_reminder') {
          notice = { title:'Check-in reminder',body:`Your shift started at ${shift.startTime}. Please check in now.`,expiresAt:window.end.toISOString() };
          eligible = !state.hasCheckIn && now >= window.checkInReminder && now < window.end;
        } else {
          notice = { title:'Checkout pending',body:`Your shift ended at ${shift.endTime}. Tap Check out to close attendance.`,expiresAt:window.cutoff.toISOString() };
          eligible = !!state.active && now >= window.checkoutReminder && now < window.cutoff;
        }
      }
    }
    const expiry = Date.parse(String(notice?.expiresAt || ""));
    if (!notice?.title || !notice?.body || !Number.isFinite(expiry) || now.getTime() >= expiry) {
      await pool.execute("UPDATE lff_attendance_shift_events SET cancelled_at=NOW(3),claim_token=NULL WHERE id=? AND sent_at IS NULL", [row.id]);
      continue;
    }
    // Keep a not-yet-due job pending: moving a shift later must not consume its
    // one-per-day key and suppress the reminder when the new time arrives.
    if (!eligible) continue;
    const token = randomUUID();
    const [claim] = await pool.execute<any>(
      `UPDATE lff_attendance_shift_events SET last_attempt_at=NOW(3), attempt_count=attempt_count+1,claim_token=?
       WHERE id=? AND sent_at IS NULL AND cancelled_at IS NULL AND (last_attempt_at IS NULL OR last_attempt_at < DATE_SUB(NOW(3), INTERVAL 2 MINUTE))`,
      [token,row.id],
    );
    if (Number(claim.affectedRows || 0) !== 1) continue;
    const userId = String(row.user_id);
    const owner = reminderOwner(userId);
    const recipientIds = /^\d+$/.test(owner) ? [owner, "dolibarr_" + owner] : [owner];
    const [owned] = await pool.query<any[]>('SELECT id FROM lff_attendance_shift_events WHERE id=? AND claim_token=? AND sent_at IS NULL AND cancelled_at IS NULL AND last_attempt_at>=DATE_SUB(NOW(3),INTERVAL 2 MINUTE)',[row.id,token]);
    if (!owned.length) continue;
    const result = await sendPushToUsers(pool, {
      // A device may currently be registered under another assigned workspace.
      // The reminder belongs to this user, so reach every active device they own.
      userIds: recipientIds,
      payload: {
        title: String(notice.title), body: String(notice.body),
        expiration: Math.floor(expiry/1000),
        categoryId: kind === "checkout_reminder" ? "ATTENDANCE_CHECKOUT_CATEGORY" : undefined,
        data: { screen: "attendance", userId, companyId: String(row.company_id), eventId: String(row.id), expiresAt:String(notice.expiresAt), ...(kind !== "auto_close" ? { reminderKey: shiftReminderKey(userId, row.company_id, row.event_date instanceof Date ? row.event_date.toISOString().slice(0, 10) : String(row.event_date).slice(0, 10), kind) } : {}), kind, intent: kind === "checkout_reminder" ? "checkout" : kind === "checkin_reminder" ? "checkin" : "review" },
      },
    });
    if (result.delivered > 0) {
      await pool.execute("UPDATE lff_attendance_shift_events SET sent_at=NOW(3),claim_token=NULL WHERE id=? AND claim_token=? AND sent_at IS NULL AND cancelled_at IS NULL", [row.id,token]);
    } else {
      console.warn("[attendance-shifts] push not accepted; queued for retry", row.company_id, row.user_id, kind, result);
    }
  }
}

export function startAttendanceShiftScheduler(
  pool: Pool,
  resolveWorkspaceShifts: () => Promise<ResolvedAttendanceShift[]>,
  onAutoClose: (shift: ResolvedAttendanceShift, date: string, cutoff: Date, activeId: string) => Promise<AttendanceRecord | null>,
): () => void {
  let running = false;
  let firstRun = true;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await ensureAttendanceShiftTables(pool);
      const shifts = (await resolveWorkspaceShifts()).filter((shift) => shift.active);
      const now = new Date();
      const localMidnight = new Date(now.getTime() + IST_OFFSET_MS);
      // Catch up recent open shifts after a server restart, including overnight
      // shifts. Normal ticks only inspect yesterday and today.
      const dates = Array.from({ length: firstRun ? 7 : 2 }, (_, offset) =>
        new Date(localMidnight.getTime() - offset * 24 * 60 * 60_000).toISOString().slice(0, 10));
      for (const shift of shifts) {
        for (const date of dates) {
          const day = new Date(`${date}T00:00:00+05:30`).getTime();
          if (!shift.workingDays.includes(new Date(day + IST_OFFSET_MS).getUTCDay())) continue;
          const window = shiftWindow(shift, date);
          if (now < window.checkInReminder) continue;
          const state = await getDayState(pool, shift, window);
          if (state.hasCheckIn || now >= window.end) await cancelQueuedEvent(pool, shift, date, "checkin_reminder");
          if (!state.hasCheckIn && now >= window.checkInReminder && now < window.end) {
            await queueEvent(pool, shift, date, "checkin_reminder", { scheduledAt: window.checkInReminder.toISOString(), notification: { title: "Check-in reminder", body: `Your shift started at ${shift.startTime}. Please check in now.`, expiresAt: window.end.toISOString() } });
          }
          if (!state.active || now >= window.cutoff) await cancelQueuedEvent(pool, shift, date, "checkout_reminder");
          if (state.active && now >= window.checkoutReminder && now < window.cutoff) {
            await queueEvent(pool, shift, date, "checkout_reminder", { activeAttendanceId: state.active.id, notification: { title: "Checkout pending", body: `Your shift ended at ${shift.endTime}. Tap Check out to close attendance.`, expiresAt: window.cutoff.toISOString() } });
          }
          if (state.active && now >= window.cutoff) {
            const record = await onAutoClose(shift, date, window.cutoff, String(state.active.id));
            if (record) {
              await queueShiftAutoCloseEvent(pool,shift,date,window.cutoff,String(state.active.id));
            }
          }
        }
      }
      await deliverPendingReminders(pool, now, resolveWorkspaceShifts);
      firstRun = false;
    } catch (error) {
      console.warn("[attendance-shifts] scheduler tick failed", error instanceof Error ? error.message : error);
    } finally { running = false; }
  };
  void tick();
  const timer = setInterval(() => void tick(), CHECK_INTERVAL_MS);
  return () => clearInterval(timer);
}
