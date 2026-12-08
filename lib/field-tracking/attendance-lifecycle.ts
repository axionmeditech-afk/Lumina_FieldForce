import type { AppUser, AttendanceRecord } from "@/lib/types";
import type * as Location from "expo-location";
import { reconcileFieldTracking, stopFieldTrackingForAttendanceEnd, prepareFieldTrackingForCheckIn as prepareTracker } from "./tracking/tracker";
import { getState, setState } from "./tracking/database";
import { getMyTrackingPolicy } from "./api";
import { notifyVisitNavigationCheckout } from "./visit-navigation-lifecycle";

/** Every signed-in role may be tracked while checked in, subject to admin policy. */
export function canAutoTrackAttendance(user: Pick<AppUser, "role"> | null | undefined): boolean {
  return Boolean(user);
}

async function trackingEnabledFor(userId: string): Promise<boolean> {
  try {
    const policy = await getMyTrackingPolicy();
    if (typeof policy?.enabled !== "boolean") throw new Error("invalid_tracking_policy");
    await setState(`tracking_policy:${userId}`, policy.enabled ? "1" : "0");
    return policy.enabled;
  } catch {
    const cached = await getState(`tracking_policy:${userId}`);
    if (cached != null) return cached === "1";
    throw new Error("Tracking setting is unavailable. Connect to the server and retry.");
  }
}

export async function prepareFieldTrackingForCheckIn(user: Pick<AppUser, "id">): Promise<boolean> {
  if (!user.id || !(await trackingEnabledFor(user.id))) return false;
  await prepareTracker();
  return true;
}

export async function startFieldTrackingForCheckIn(
  user: Pick<AppUser, "id" | "companyId" | "role">,
  record: AttendanceRecord,
  initialLocation?: Location.LocationObject,
): Promise<boolean> {
  if (!canAutoTrackAttendance(user) || record.type !== "checkin") return false;
  return reconcileFieldTracking(user.id, record, initialLocation);
}

export async function stopFieldTrackingForCheckOut(userId: string | null | undefined, attendanceId?: string): Promise<boolean> {
  if (userId) {
    const applies = await stopFieldTrackingForAttendanceEnd(userId, attendanceId);
    if (applies) notifyVisitNavigationCheckout();
    return applies;
  }
  return false;
}

/** Restore a prior task on reload without prompting the user for permissions. */
export async function restoreFieldTrackingForActiveAttendance(
  user: Pick<AppUser, "id" | "role" | "companyId"> | null | undefined,
  active?: AttendanceRecord | null,
  options: { restartNative?: boolean } = {},
): Promise<void> {
  if (!user?.id || !canAutoTrackAttendance(user)) return;
  // Disabling route capture does not end attendance or employee directions.
  await reconcileFieldTracking(user.id, active, undefined, { ...options, onAttendanceEnded: notifyVisitNavigationCheckout });
}
