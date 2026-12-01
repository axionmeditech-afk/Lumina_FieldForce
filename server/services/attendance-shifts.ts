import { createHash } from "node:crypto";
import type { Pool } from "mysql2/promise";
import type { AttendanceRecord, AttendanceShift, WorkspaceShiftSettings } from "@/lib/types";
import { sendPushToUsers } from "./push-notifications";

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
        PRIMARY KEY (id),
        UNIQUE KEY uk_lff_shift_event_once (company_id, user_id, event_date, event_kind)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.execute("ALTER TABLE lff_attendance_shift_events ADD COLUMN IF NOT EXISTS sent_at DATETIME(3) NULL");
      await pool.execute("ALTER TABLE lff_attendance_shift_events ADD COLUMN IF NOT EXISTS last_attempt_at DATETIME(3) NULL");
      await pool.execute("ALTER TABLE lff_attendance_shift_events ADD COLUMN IF NOT EXISTS attempt_count INT NOT NULL DEFAULT 0");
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

export function shiftWindow(shift: AttendanceShift, date: string) {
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

async function queueEvent(pool: Pool, shift: AttendanceShift, date: string, kind: string, details: object): Promise<void> {
  const id = createHash("sha256").update(`${shift.companyId}:${shift.userId}:${date}:${kind}`).digest("hex");
  await pool.execute(
    "INSERT IGNORE INTO lff_attendance_shift_events (id,company_id,user_id,event_date,event_kind,details) VALUES (?,?,?,?,?,?)",
    [id, shift.companyId, shift.userId, date, kind, JSON.stringify(details)],
  );
}

async function cancelQueuedEvent(pool: Pool, shift: AttendanceShift, date: string, kind: string): Promise<void> {
  await pool.execute(
    "UPDATE lff_attendance_shift_events SET sent_at=NOW(3) WHERE company_id=? AND user_id=? AND event_date=? AND event_kind=? AND sent_at IS NULL",
    [shift.companyId, shift.userId, date, kind],
  );
}

async function getDayState(pool: Pool, shift: AttendanceShift, window: ReturnType<typeof shiftWindow>) {
  const start = new Date(window.start.getTime() - 3 * 60 * 60_000).toISOString().slice(0, 19).replace("T", " ");
  const end = window.cutoff.toISOString().slice(0, 19).replace("T", " ");
  const [rows] = await pool.query<any[]>(
    "SELECT * FROM lff_attendance WHERE user_id=? AND company_id=? AND timestamp BETWEEN ? AND ? ORDER BY timestamp ASC",
    [shift.userId, shift.companyId, start, end],
  );
  let active: any = null;
  for (const row of rows) {
    if (row.type === "checkin") active = row;
    else if (row.type === "checkout") active = null;
  }
  return { hasCheckIn: rows.some((row) => row.type === "checkin"), active };
}

async function deliverPendingReminders(pool: Pool, now: Date): Promise<void> {
  const [rows] = await pool.query<any[]>(
    `SELECT id, company_id, user_id, event_kind, details FROM lff_attendance_shift_events
     WHERE sent_at IS NULL AND event_kind IN ('checkin_reminder','checkout_reminder','auto_close')
       AND (last_attempt_at IS NULL OR last_attempt_at < DATE_SUB(NOW(3), INTERVAL 2 MINUTE))
     ORDER BY created_at ASC LIMIT 100`,
  );
  for (const row of rows) {
    let details: any = {};
    try { details = JSON.parse(String(row.details || "{}")); } catch { /* malformed event expires below */ }
    const notice = details.notification;
    const expiry = Date.parse(String(notice?.expiresAt || ""));
    if (!notice?.title || !notice?.body || !Number.isFinite(expiry) || now.getTime() >= expiry) {
      await pool.execute("UPDATE lff_attendance_shift_events SET sent_at=NOW(3) WHERE id=? AND sent_at IS NULL", [row.id]);
      continue;
    }
    const [claim] = await pool.execute<any>(
      `UPDATE lff_attendance_shift_events SET last_attempt_at=NOW(3), attempt_count=attempt_count+1
       WHERE id=? AND sent_at IS NULL AND (last_attempt_at IS NULL OR last_attempt_at < DATE_SUB(NOW(3), INTERVAL 2 MINUTE))`,
      [row.id],
    );
    if (Number(claim.affectedRows || 0) !== 1) continue;
    const kind = String(row.event_kind);
    const userId = String(row.user_id);
    const recipientIds = /^\d+$/.test(userId) ? [userId, `dolibarr_${userId}`] : [userId];
    const result = await sendPushToUsers(pool, {
      // A device may currently be registered under another assigned workspace.
      // The reminder belongs to this user, so reach every active device they own.
      userIds: recipientIds,
      payload: {
        title: String(notice.title), body: String(notice.body),
        categoryId: kind === "checkout_reminder" ? "ATTENDANCE_CHECKOUT_CATEGORY" : undefined,
        data: { screen: "attendance", kind, intent: kind === "checkout_reminder" ? "checkout" : kind === "checkin_reminder" ? "checkin" : "review" },
      },
    });
    if (result.delivered > 0) {
      await pool.execute("UPDATE lff_attendance_shift_events SET sent_at=NOW(3) WHERE id=? AND sent_at IS NULL", [row.id]);
    } else {
      console.warn("[attendance-shifts] push not accepted; queued for retry", row.company_id, row.user_id, kind, result);
    }
  }
}

export function startAttendanceShiftScheduler(
  pool: Pool,
  resolveWorkspaceShifts: () => Promise<AttendanceShift[]>,
  onAutoClose: (shift: AttendanceShift, date: string, cutoff: Date, activeId: string) => Promise<AttendanceRecord | null>,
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
              await queueEvent(pool, shift, date, "auto_close", { activeAttendanceId: state.active.id, cutoffAt: window.cutoff.toISOString(), closedAt: new Date().toISOString(), reason: "shift_cutoff", notification: { title: "Shift auto-closed - review needed", body: "Your shift closed at the configured cutoff because no checkout was received. Open Attendance to review it.", expiresAt: new Date(window.cutoff.getTime() + 24 * 60 * 60_000).toISOString() } });
            }
          }
        }
      }
      await deliverPendingReminders(pool, now);
      firstRun = false;
    } catch (error) {
      console.warn("[attendance-shifts] scheduler tick failed", error instanceof Error ? error.message : error);
    } finally { running = false; }
  };
  void tick();
  const timer = setInterval(() => void tick(), CHECK_INTERVAL_MS);
  return () => clearInterval(timer);
}
