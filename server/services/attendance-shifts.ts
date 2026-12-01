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
      await pool.execute(`CREATE TABLE IF NOT EXISTS lff_attendance_shifts (
        company_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        user_name VARCHAR(191) NOT NULL,
        timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
        start_time TIME NOT NULL DEFAULT '09:00:00',
        end_time TIME NOT NULL DEFAULT '18:00:00',
        working_days_json VARCHAR(64) NOT NULL DEFAULT '[1,2,3,4,5,6]',
        checkin_reminder_minutes SMALLINT NOT NULL DEFAULT 15,
        checkout_reminder_minutes SMALLINT NOT NULL DEFAULT 10,
        auto_close_minutes SMALLINT NOT NULL DEFAULT 120,
        active TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (company_id, user_id),
        KEY idx_lff_attendance_shifts_active (active, company_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.execute(`CREATE TABLE IF NOT EXISTS lff_attendance_shift_events (
        id VARCHAR(64) NOT NULL,
        company_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        event_date DATE NOT NULL,
        event_kind VARCHAR(48) NOT NULL,
        details LONGTEXT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (id),
        UNIQUE KEY uk_lff_shift_event_once (company_id, user_id, event_date, event_kind)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    })().catch((error) => {
      tablesReady = null;
      throw error;
    });
  }
  return tablesReady;
}

export function mapAttendanceShift(row: any): AttendanceShift {
  let workingDays = [1, 2, 3, 4, 5, 6];
  try {
    const parsed = JSON.parse(String(row.working_days_json || "[]"));
    if (Array.isArray(parsed)) workingDays = parsed.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6);
  } catch { /* use default */ }
  return {
    userId: String(row.user_id),
    userName: String(row.user_name || "Employee"),
    companyId: String(row.company_id),
    timezone: String(row.timezone || "Asia/Kolkata"),
    startTime: String(row.start_time || "09:00").slice(0, 5),
    endTime: String(row.end_time || "18:00").slice(0, 5),
    workingDays,
    checkInReminderMinutes: Number(row.checkin_reminder_minutes ?? 15),
    checkoutReminderMinutes: Number(row.checkout_reminder_minutes ?? 10),
    autoCloseMinutes: Number(row.auto_close_minutes ?? 120),
    active: Boolean(row.active),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at || ""),
  };
}

export async function listAttendanceShifts(pool: Pool, companyId: string): Promise<AttendanceShift[]> {
  await ensureAttendanceShiftTables(pool);
  const [rows] = await pool.query<any[]>("SELECT * FROM lff_attendance_shifts WHERE company_id=? ORDER BY user_name", [companyId]);
  return rows.map(mapAttendanceShift);
}

export async function upsertAttendanceShift(pool: Pool, shift: AttendanceShift): Promise<AttendanceShift> {
  await ensureAttendanceShiftTables(pool);
  await pool.execute(
    `INSERT INTO lff_attendance_shifts
      (company_id,user_id,user_name,timezone,start_time,end_time,working_days_json,checkin_reminder_minutes,checkout_reminder_minutes,auto_close_minutes,active)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE user_name=VALUES(user_name), timezone=VALUES(timezone), start_time=VALUES(start_time),
       end_time=VALUES(end_time), working_days_json=VALUES(working_days_json), checkin_reminder_minutes=VALUES(checkin_reminder_minutes),
       checkout_reminder_minutes=VALUES(checkout_reminder_minutes), auto_close_minutes=VALUES(auto_close_minutes), active=VALUES(active)`,
    [shift.companyId, shift.userId, shift.userName, "Asia/Kolkata", `${shift.startTime}:00`, `${shift.endTime}:00`,
      JSON.stringify(shift.workingDays), shift.checkInReminderMinutes, shift.checkoutReminderMinutes, shift.autoCloseMinutes, shift.active ? 1 : 0],
  );
  const [rows] = await pool.query<any[]>("SELECT * FROM lff_attendance_shifts WHERE company_id=? AND user_id=? LIMIT 1", [shift.companyId, shift.userId]);
  return mapAttendanceShift(rows[0]);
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

async function claimEvent(pool: Pool, shift: AttendanceShift, date: string, kind: string, details: object): Promise<boolean> {
  const id = createHash("sha256").update(`${shift.companyId}:${shift.userId}:${date}:${kind}`).digest("hex");
  const [result] = await pool.execute<any>(
    "INSERT IGNORE INTO lff_attendance_shift_events (id,company_id,user_id,event_date,event_kind,details) VALUES (?,?,?,?,?,?)",
    [id, shift.companyId, shift.userId, date, kind, JSON.stringify(details)],
  );
  return Number(result.affectedRows || 0) === 1;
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

async function sendReminder(pool: Pool, shift: AttendanceShift, title: string, body: string, kind: string) {
  return sendPushToUsers(pool, {
    userIds: [shift.userId],
    companyId: shift.companyId,
    payload: {
      title,
      body,
      categoryId: kind === "checkout_reminder" ? "ATTENDANCE_CHECKOUT_CATEGORY" : undefined,
      data: { screen: "attendance", kind, intent: kind === "checkout_reminder" ? "checkout" : "checkin" },
    },
  });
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
      const workspaceShifts = await resolveWorkspaceShifts();
      const [rows] = await pool.query<any[]>("SELECT * FROM lff_attendance_shifts");
      const overrides = new Map(rows.map((row) => {
        const shift = mapAttendanceShift(row);
        return [`${shift.companyId}:${shift.userId}`, shift] as const;
      }));
      const shifts = workspaceShifts.map((shift) => overrides.get(`${shift.companyId}:${shift.userId}`) || shift).filter((shift) => shift.active);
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
          if (!state.hasCheckIn && now >= window.checkInReminder && now < window.end && await claimEvent(pool, shift, date, "checkin_reminder", { scheduledAt: window.checkInReminder.toISOString() })) {
            await sendReminder(pool, shift, "Check-in reminder", `Your shift started at ${shift.startTime}. Please check in now.`, "checkin_reminder");
          }
          if (state.active && now >= window.checkoutReminder && now < window.cutoff && await claimEvent(pool, shift, date, "checkout_reminder", { activeAttendanceId: state.active.id })) {
            await sendReminder(pool, shift, "Checkout pending", `Your shift ended at ${shift.endTime}. Tap Check out to close attendance.`, "checkout_reminder");
          }
          if (state.active && now >= window.cutoff) {
            const record = await onAutoClose(shift, date, window.cutoff, String(state.active.id));
            if (record && await claimEvent(pool, shift, date, "auto_close", { activeAttendanceId: state.active.id, cutoffAt: window.cutoff.toISOString(), closedAt: new Date().toISOString(), reason: "shift_cutoff" })) {
              await sendReminder(pool, shift, "Shift auto-closed - review needed", "Your shift closed at the configured cutoff because no checkout was received. Open Attendance to review it.", "auto_closed");
            }
          }
        }
      }
      firstRun = false;
    } catch (error) {
      console.warn("[attendance-shifts] scheduler tick failed", error instanceof Error ? error.message : error);
    } finally { running = false; }
  };
  void tick();
  const timer = setInterval(() => void tick(), CHECK_INTERVAL_MS);
  return () => clearInterval(timer);
}
