import { createReminderGate } from "./shift-reminder-key";
import { getApiToken, getCurrentUser } from "./storage";
import { Platform } from "react-native";
import Constants from "expo-constants";
import AsyncStorage from "@react-native-async-storage/async-storage";

type NotificationsModule = typeof import("expo-notifications");

const ATTENDANCE_CHANNEL_ID = "attendance_auto_checkout";
const CHECKIN_AVAILABLE_THROTTLE_PREFIX = "@lumina_checkin_available_v1:";

const reminderGate = createReminderGate({
  owner: async () => await getApiToken() ? (await getCurrentUser())?.id ?? null : null,
  read: () => AsyncStorage.getItem("@lumina_presented_shift_reminders_v1"),
  write: (value) => AsyncStorage.setItem("@lumina_presented_shift_reminders_v1", value),
});

let channelReady = false;
let permissionAskedThisRun = false;
let notificationsModule: NotificationsModule | null | undefined;
let handlerConfigured = false;
export const ATTENDANCE_CHECKOUT_ACTION = "ATTENDANCE_CHECKOUT";
export const ATTENDANCE_CHECKOUT_CATEGORY = "ATTENDANCE_CHECKOUT_CATEGORY";

function isExpoGo(): boolean {
  // appOwnership is deprecated and can be null in newer Expo Go clients.
  // expoGoConfig is present only when the app is running inside Expo Go; a
  // development build still loads the native notifications module normally.
  return Constants.appOwnership === "expo" || Constants.expoGoConfig != null;
}

export async function getNotificationsModule(): Promise<NotificationsModule | null> {
  if (Platform.OS === "web" || isExpoGo()) return null;
  if (notificationsModule !== undefined) return notificationsModule;
  try {
    notificationsModule = await import("expo-notifications");
  } catch {
    notificationsModule = null;
  }
  if (notificationsModule && !handlerConfigured) {
    notificationsModule.setNotificationHandler({
      handleNotification: async (notification) => {
        const show = await reminderGate(notification.request.content.data ?? {});
        return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
      },
    });
    handlerConfigured = true;
  }
  return notificationsModule;
}

export async function ensureAttendanceNotificationChannel(): Promise<void> {
  if (channelReady) return;
  const notifications = await getNotificationsModule();
  if (!notifications) return;
  if (Platform.OS === "android") {
    await notifications.setNotificationChannelAsync(ATTENDANCE_CHANNEL_ID, {
      name: "Attendance checkout alerts",
      importance: notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 250, 180, 250],
      lightColor: "#2563EB",
      lockscreenVisibility: notifications.AndroidNotificationVisibility.PUBLIC,
      sound: "default",
    });
  }
  await notifications.setNotificationCategoryAsync(
    ATTENDANCE_CHECKOUT_CATEGORY,
    [{
      identifier: ATTENDANCE_CHECKOUT_ACTION,
      buttonTitle: "Check out",
      options: { opensAppToForeground: true },
    }],
  );
  channelReady = true;
}

export async function ensureAttendanceNotificationPermission(request = false): Promise<boolean> {
  const notifications = await getNotificationsModule();
  if (!notifications) return false;
  await ensureAttendanceNotificationChannel().catch(() => undefined);
  let permissions = await notifications.getPermissionsAsync();
  if (!permissions.granted && request && !permissionAskedThisRun) {
    permissionAskedThisRun = true;
    permissions = await notifications.requestPermissionsAsync();
  }
  return permissions.granted || permissions.status === notifications.PermissionStatus.GRANTED;
}

export async function notifyAutoCheckoutPending(options: {
  detectedAt: string;
  distanceMeters?: number | null;
}): Promise<void> {
  const notifications = await getNotificationsModule();
  if (!notifications) return;
  if (!(await ensureAttendanceNotificationPermission(false))) return;
  const detected = new Date(options.detectedAt);
  const timeLabel = Number.isFinite(detected.getTime())
    ? detected.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : "the detected time";
  const distanceLabel =
    typeof options.distanceMeters === "number" && Number.isFinite(options.distanceMeters)
      ? ` (${Math.round(options.distanceMeters)}m from office)`
      : "";
  await notifications.scheduleNotificationAsync({
    content: {
      title: "Checkout detected outside office",
      body: `Office exit confirmed at ${timeLabel}${distanceLabel}. Checkout is saved on this phone and syncing automatically.`,
      sound: "default",
      priority: notifications.AndroidNotificationPriority.HIGH,
      data: { screen: "attendance", kind: "auto_checkout_pending", detectedAt: options.detectedAt },
    },
    identifier: "attendance_auto_checkout",
    trigger: Platform.OS === "android" ? { channelId: ATTENDANCE_CHANNEL_ID } : null,
  });
}

export async function notifyAutoCheckoutSynced(options: {
  detectedAt?: string | null;
} = {}): Promise<void> {
  const notifications = await getNotificationsModule();
  if (!notifications) return;
  if (!(await ensureAttendanceNotificationPermission(false))) return;
  const detected = options.detectedAt ? new Date(options.detectedAt) : null;
  const timeLabel = detected && Number.isFinite(detected.getTime())
    ? detected.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;
  await notifications.scheduleNotificationAsync({
    content: {
      title: "Attendance checked out",
      body: timeLabel
        ? `Your checkout detected at ${timeLabel} has been synced.`
        : "Your auto-checkout has been synced.",
      sound: "default",
      priority: notifications.AndroidNotificationPriority.DEFAULT,
      data: { screen: "attendance", kind: "auto_checkout_synced" },
    },
    identifier: "attendance_auto_checkout",
    trigger: Platform.OS === "android" ? { channelId: ATTENDANCE_CHANNEL_ID } : null,
  });
}

export async function notifyCheckInAvailable(zoneId: string, zoneName: string): Promise<void> {
  const notifications = await getNotificationsModule();
  if (!notifications || !(await ensureAttendanceNotificationPermission(false))) return;
  const throttleKey = `${CHECKIN_AVAILABLE_THROTTLE_PREFIX}${zoneId}`;
  const now = Date.now();
  const previous = Number(await AsyncStorage.getItem(throttleKey)) || 0;
  if (now - previous < 30 * 60_000) return;
  await AsyncStorage.setItem(throttleKey, String(now));
  await notifications.scheduleNotificationAsync({
    identifier: `attendance_checkin_available_${zoneId}`.slice(0, 100),
    content: {
      title: "You can check in now",
      body: `You entered ${zoneName}. Open Attendance when you are ready to check in.`,
      sound: "default",
      priority: notifications.AndroidNotificationPriority.HIGH,
      data: { screen: "attendance", kind: "checkin_available", zoneId },
    },
    trigger: Platform.OS === "android" ? { channelId: ATTENDANCE_CHANNEL_ID } : null,
  });
}
