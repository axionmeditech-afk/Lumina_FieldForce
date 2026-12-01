import type { AppUser, AttendanceRecord } from "@/lib/types";
import type * as Location from "expo-location";
import { restoreFieldTracker, startFieldTracking, stopFieldTracking } from "./tracking/tracker";
import { prepareFieldTrackingForCheckIn as prepareTracker } from "./tracking/tracker";
import { getActiveSession, getState, setState } from "./tracking/database";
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
  } catch (error) {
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
  if (!canAutoTrackAttendance(user) || record.type !== "checkin" || record.userId !== user.id) return false;
  if (!(await trackingEnabledFor(user.id))) return false;
  const companyId = record.companyId || user.companyId;
  if (!companyId) throw new Error("A workspace is required to start live field tracking.");
  await startFieldTracking(user.id, companyId, initialLocation);
  return true;
}

export async function stopFieldTrackingForCheckOut(userId: string | null | undefined): Promise<void> {
  notifyVisitNavigationCheckout();
  if (userId) await stopFieldTracking(userId);
}

/** Restore a prior task on reload without prompting the user for permissions. */
export async function restoreFieldTrackingForActiveAttendance(
  user: Pick<AppUser, "id" | "role" | "companyId"> | null | undefined,
  active: AttendanceRecord | null,
): Promise<void> {
  if (!user?.id || !canAutoTrackAttendance(user)) return;
  if (!(await trackingEnabledFor(user.id))) {
    await stopFieldTracking(user.id, false);
    return;
  }
  if (active?.userId !== user.id) {
    notifyVisitNavigationCheckout();
    await stopFieldTracking(user.id);
    return;
  }

  const existing = await getActiveSession(user.id);
  if (existing) {
    await restoreFieldTracker(user.id);
    return;
  }

  // Recover an already checked-in employee if the initial tracker start was interrupted.
  const companyId = active.companyId || user.companyId;
  if (companyId) await startFieldTracking(user.id, companyId);
}
