import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import { Platform } from "react-native";
import { getApiBaseUrlCandidates, getAttendanceStatus, getMyAttendanceShiftRemote } from "@/lib/attendance-api";
import {
  ATTENDANCE_CHECKOUT_ACTION,
  ATTENDANCE_CHECKOUT_CATEGORY,
  ensureAttendanceNotificationPermission,
  getNotificationsModule,
} from "@/lib/attendance-notifications";
import { getApiToken, getOrCreateDeviceId } from "@/lib/storage";

const EMPLOYEE_ALERTS_CHANNEL = "employee_alerts";
const PUSH_REGISTRATION_KEY = "@lumina_employee_push_registration_v1";
const LOCAL_EVENT_THROTTLE_PREFIX = "@lumina_local_notification_v1:";
const LOCAL_SHIFT_CHECKIN_ID = "attendance_shift_checkin_reminder";
const LOCAL_SHIFT_CHECKOUT_ID = "attendance_shift_checkout_reminder";

type StoredRegistration = {
  token: string;
  userId: string;
  deviceId: string;
};

let registrationInFlight: Promise<boolean> | null = null;

async function authenticatedRequest(path: string, init: RequestInit): Promise<Response> {
  const token = await getApiToken();
  if (!token) throw new Error("No authenticated API session is available.");
  const candidates = await getApiBaseUrlCandidates();
  let lastError: unknown = null;
  for (const base of candidates) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7_000);
    try {
      const response = await fetch(`${base}${path}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...(init.headers || {}),
        },
        signal: controller.signal,
      });
      if (response.status === 404 || response.status >= 500) {
        lastError = new Error(`Notification API returned HTTP ${response.status}`);
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Notification API is unavailable.");
}

export async function ensureEmployeeNotificationChannel(): Promise<void> {
  const notifications = await getNotificationsModule();
  if (!notifications || Platform.OS !== "android") return;
  await notifications.setNotificationChannelAsync(EMPLOYEE_ALERTS_CHANNEL, {
    name: "Employee alerts and field visits",
    description: "New field visits and important alerts from your supervisor.",
    importance: notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 250, 150, 250],
    lightColor: "#2563EB",
    lockscreenVisibility: notifications.AndroidNotificationVisibility.PUBLIC,
    sound: "default",
  });
}

export async function refreshLocalShiftReminders(): Promise<void> {
  const notifications = await getNotificationsModule();
  if (!notifications || !(await ensureAttendanceNotificationPermission(false))) return;
  await ensureEmployeeNotificationChannel();
  const [shift, status] = await Promise.all([getMyAttendanceShiftRemote(), getAttendanceStatus()]);
  await Promise.all([
    notifications.cancelScheduledNotificationAsync(LOCAL_SHIFT_CHECKIN_ID).catch(() => undefined),
    notifications.cancelScheduledNotificationAsync(LOCAL_SHIFT_CHECKOUT_ID).catch(() => undefined),
  ]);
  if (!shift?.active) return;
  const now = new Date();
  const ist = new Date(now.getTime() + 330 * 60_000);
  const todayIsWorkingDay = shift.workingDays.includes(ist.getUTCDay());
  const makeTarget = (time: string, extraMinutes: number) => {
    const [hour, minute] = time.split(":").map(Number);
    return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), hour, minute + extraMinutes) - 330 * 60_000);
  };
  const hasCheckIn = status.records.some((record) => record.type === "checkin");
  const checkInTarget = makeTarget(shift.startTime, shift.checkInReminderMinutes);
  if (todayIsWorkingDay && !status.active && !hasCheckIn && checkInTarget.getTime() > now.getTime()) {
    await notifications.scheduleNotificationAsync({
      identifier: LOCAL_SHIFT_CHECKIN_ID,
      content: { title: "Check-in reminder", body: `Your shift started at ${shift.startTime}. Please check in now.`, sound: "default", data: { screen: "attendance", kind: "local_checkin_reminder" } },
      trigger: { type: notifications.SchedulableTriggerInputTypes.DATE, date: checkInTarget, ...(Platform.OS === "android" ? { channelId: EMPLOYEE_ALERTS_CHANNEL } : {}) },
    });
  }
  const [startHour, startMinute] = shift.startTime.split(":").map(Number);
  const [endHour, endMinute] = shift.endTime.split(":").map(Number);
  const overnight = endHour * 60 + endMinute <= startHour * 60 + startMinute;
  const activeDate = status.active?.timestamp ? new Date(Date.parse(status.active.timestamp) + 330 * 60_000) : ist;
  const activeDay = activeDate.toISOString().slice(0, 10);
  const checkoutTarget = new Date(Date.parse(`${activeDay}T00:00:00+05:30`) + (endHour * 60 + endMinute + shift.checkoutReminderMinutes + (overnight ? 1440 : 0)) * 60_000);
  if (status.active && checkoutTarget.getTime() > now.getTime()) {
    await notifications.scheduleNotificationAsync({
      identifier: LOCAL_SHIFT_CHECKOUT_ID,
      content: { title: "Checkout pending", body: "Tap Check out to close your attendance.", sound: "default", categoryIdentifier: ATTENDANCE_CHECKOUT_CATEGORY, data: { screen: "attendance", kind: "local_checkout_reminder", intent: "checkout" } },
      trigger: { type: notifications.SchedulableTriggerInputTypes.DATE, date: checkoutTarget, ...(Platform.OS === "android" ? { channelId: EMPLOYEE_ALERTS_CHANNEL } : {}) },
    });
  }
}

type LocalEmployeeEvent = {
  key: string;
  title: string;
  body: string;
  screen: "field-visits" | "field-tracking" | "attendance" | "notifications";
  kind: string;
  assignmentId?: string;
  minimumIntervalMs?: number;
  sound?: boolean;
};

async function notifyLocalEmployeeEvent(event: LocalEmployeeEvent): Promise<void> {
  const notifications = await getNotificationsModule();
  if (!notifications || !(await ensureAttendanceNotificationPermission(false))) return;
  await ensureEmployeeNotificationChannel();
  const throttleKey = `${LOCAL_EVENT_THROTTLE_PREFIX}${event.key}`;
  const previous = Number(await AsyncStorage.getItem(throttleKey)) || 0;
  const now = Date.now();
  if (now - previous < (event.minimumIntervalMs ?? 60_000)) return;
  await AsyncStorage.setItem(throttleKey, String(now));
  await notifications.scheduleNotificationAsync({
    identifier: `lumina_${event.key}`.slice(0, 100),
    content: {
      title: event.title,
      body: event.body,
      sound: event.sound === false ? undefined : "default",
      priority: notifications.AndroidNotificationPriority.HIGH,
      data: {
        screen: event.screen,
        kind: event.kind,
        ...(event.assignmentId ? { assignmentId: event.assignmentId } : {}),
      },
    },
    trigger: Platform.OS === "android" ? { channelId: EMPLOYEE_ALERTS_CHANNEL } : null,
  });
}

export function notifyVisitNavigationStarted(assignmentId: string, placeName: string): Promise<void> {
  return notifyLocalEmployeeEvent({
    key: `navigation_started_${assignmentId}`,
    title: "Directions active",
    body: `Navigation to ${placeName} is running. Lumina will alert you after verified arrival.`,
    screen: "field-visits",
    kind: "navigation_started",
    assignmentId,
    minimumIntervalMs: 5 * 60_000,
    sound: false,
  });
}

export function notifyVisitArrived(assignmentId: string, placeName: string): Promise<void> {
  return notifyLocalEmployeeEvent({
    key: `visit_arrived_${assignmentId}`,
    title: `Reached ${placeName}`,
    body: "Your location was verified inside the visit geofence. Start the visit when ready.",
    screen: "field-visits",
    kind: "visit_arrived",
    assignmentId,
    minimumIntervalMs: 24 * 60 * 60_000,
  });
}

export function notifyRouteUpdated(assignmentId: string, placeName: string): Promise<void> {
  return notifyLocalEmployeeEvent({
    key: `route_updated_${assignmentId}`,
    title: "Route updated",
    body: `A new route to ${placeName} is ready after the detected deviation.`,
    screen: "field-visits",
    kind: "route_updated",
    assignmentId,
    minimumIntervalMs: 10 * 60_000,
    sound: false,
  });
}

export async function registerEmployeePushNotifications(userId: string): Promise<boolean> {
  if (!userId || Platform.OS === "web") return false;
  if (registrationInFlight) return registrationInFlight;
  registrationInFlight = (async () => {
    const notifications = await getNotificationsModule();
    if (!notifications) return false;
    if (!(await ensureAttendanceNotificationPermission(true))) return false;
    await ensureEmployeeNotificationChannel();
    const projectId =
      Constants.easConfig?.projectId ||
      (Constants.expoConfig?.extra?.eas as { projectId?: string } | undefined)?.projectId;
    if (!projectId) {
      console.warn("[push] EAS projectId is missing; employee push registration skipped.");
      return false;
    }
    const expoToken = (await notifications.getExpoPushTokenAsync({ projectId })).data;
    const deviceId = await getOrCreateDeviceId();
    const response = await authenticatedRequest("/notifications/devices", {
      method: "POST",
      body: JSON.stringify({ token: expoToken, deviceId, platform: Platform.OS }),
    });
    if (!response.ok) throw new Error(`Push registration failed with HTTP ${response.status}`);
    await AsyncStorage.setItem(PUSH_REGISTRATION_KEY, JSON.stringify({ token: expoToken, userId, deviceId }));
    return true;
  })().catch((error) => {
    // Missing/invalid FCM credentials must not prevent login or app startup.
    console.warn("[push] employee notification registration unavailable", error instanceof Error ? error.message : error);
    return false;
  }).finally(() => {
    registrationInFlight = null;
  });
  return registrationInFlight;
}

export async function unregisterEmployeePushNotifications(): Promise<void> {
  const raw = await AsyncStorage.getItem(PUSH_REGISTRATION_KEY);
  if (!raw) return;
  let registration: StoredRegistration | null = null;
  try {
    registration = JSON.parse(raw) as StoredRegistration;
  } catch {
    await AsyncStorage.removeItem(PUSH_REGISTRATION_KEY);
    return;
  }
  try {
    await authenticatedRequest("/notifications/devices", {
      method: "DELETE",
      body: JSON.stringify({ token: registration.token, deviceId: registration.deviceId }),
    });
  } finally {
    await AsyncStorage.removeItem(PUSH_REGISTRATION_KEY);
  }
}

export async function installEmployeeNotificationTapHandler(
  navigate: (screen: "field-visits" | "field-tracking" | "attendance" | "notifications", intent?: "checkout") => void,
): Promise<() => void> {
  const notifications = await getNotificationsModule();
  if (!notifications) return () => undefined;
  const open = (data: Record<string, unknown>, actionIdentifier?: string) => {
    const screen = String(data.screen || "notifications");
    if (screen === "field-visits" || screen === "field-tracking" || screen === "attendance" || screen === "notifications") {
      navigate(screen, actionIdentifier === ATTENDANCE_CHECKOUT_ACTION || data.intent === "checkout" ? "checkout" : undefined);
    }
  };
  const subscription = notifications.addNotificationResponseReceivedListener((response) => {
    open((response.notification.request.content.data || {}) as Record<string, unknown>, response.actionIdentifier);
  });
  const initial = await notifications.getLastNotificationResponseAsync();
  if (initial) {
    open((initial.notification.request.content.data || {}) as Record<string, unknown>, initial.actionIdentifier);
    notifications.clearLastNotificationResponse();
  }
  return () => subscription.remove();
}
