import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

async function loadModule(entry: string, mocks: Record<string, any>, globals: Record<string, any> = {}) {
  const result = await build({
    entryPoints: [entry], bundle: true, write: false, platform: "node", format: "cjs",
    plugins: [{ name: "notification-test-adapters", setup(builder) {
      builder.onResolve({ filter: /.*/ }, (args) => args.path in mocks ? { path: args.path, external: true } : undefined);
    } }],
  });
  const module = { exports: {} as any };
  runInNewContext(result.outputFiles[0].text, {
    module, exports: module.exports,
    require: (name: string) => { if (!(name in mocks)) throw new Error(`Unexpected dependency: ${name}`); return mocks[name]; },
    console: { ...console, warn: () => {} }, __DEV__: false, process: { env: {} },
    setTimeout, clearTimeout, AbortController, ...globals,
  });
  return module.exports;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function harness(clockIso = "2026-12-01T03:30:00Z") {
  const clock = Date.parse(clockIso); // Default: Tuesday, 09:00 IST.
  class Clock extends Date { constructor(value: any = clock) { super(value); } static now() { return clock; } }
  const state = {
    user: { id: "employee-a" } as { id: string } | null, token: "session-a" as string | null,
    shift: { userId: "employee-a", companyId: "office", active: true, startTime: "09:00", endTime: "18:00", workingDays: [2], checkInReminderMinutes: 15, checkoutReminderMinutes: 10 },
    status: { active: null, records: [] } as any,
    shiftRequest: null as (() => Promise<any>) | null,
    schedule: null as (() => Promise<void>) | null,
    cancelFails: false,
    response: null as any,
  };
  const scheduled = new Map<string, any>();
  const notifications = {
    AndroidImportance: { HIGH: 4 }, AndroidNotificationVisibility: { PUBLIC: 1 }, SchedulableTriggerInputTypes: { DATE: "date" },
    setNotificationChannelAsync: async () => {},
    cancelScheduledNotificationAsync: async (id: string) => { if (state.cancelFails) throw new Error("native cancellation failed"); scheduled.delete(id); },
    scheduleNotificationAsync: async (notice: any) => { await state.schedule?.(); scheduled.set(notice.identifier, notice); },
    addNotificationResponseReceivedListener: () => ({ remove: () => {} }),
    getLastNotificationResponseAsync: async () => state.response,
    clearLastNotificationResponse: () => { state.response = null; },
  };
  const api = await loadModule("lib/employee-notifications.ts", {
    "@react-native-async-storage/async-storage": {}, "expo-constants": {}, "react-native": { Platform: { OS: "android" } },
    "@/lib/attendance-api": { getMyAttendanceShiftRemote: async () => state.shiftRequest ? state.shiftRequest() : structuredClone(state.shift), getAttendanceStatus: async () => structuredClone(state.status) },
    "@/lib/attendance-notifications": { getNotificationsModule: async () => notifications, ensureAttendanceNotificationPermission: async () => true, ATTENDANCE_CHECKOUT_ACTION: "checkout", ATTENDANCE_CHECKOUT_CATEGORY: "checkout-category" },
    "@/lib/storage": { getCurrentUser: async () => state.user, getApiToken: async () => state.token },
  }, { Date: Clock });
  return { api, state, scheduled };
}

test("local reminders carry their owner and are cancelled on sign-out", async () => {
  const { api, state, scheduled } = await harness();
  await api.refreshLocalShiftReminders();
  assert.equal(scheduled.size, 1);
  assert.equal([...scheduled.values()][0].content.data.userId, "employee-a");
  state.user = null; state.token = null;
  await api.clearLocalShiftReminders();
  assert.equal(scheduled.size, 0);
  await api.refreshLocalShiftReminders();
  assert.equal(scheduled.size, 0);
});

test("logout invalidates a delayed response and waits for an in-flight native schedule", async () => {
  const { api, state, scheduled } = await harness();
  const response = deferred<any>();
  const requestStarted = deferred<void>();
  state.shiftRequest = () => { requestStarted.resolve(); return response.promise; };
  const refresh = api.refreshLocalShiftReminders();
  await requestStarted.promise;
  state.user = null; state.token = null;
  await api.clearLocalShiftReminders();
  response.resolve(state.shift);
  await refresh;
  assert.equal(scheduled.size, 0, "a late HTTP response cannot recreate another user's reminder");

  state.user = { id: "employee-a" }; state.token = "session-a"; state.shiftRequest = null;
  const scheduleStarted = deferred<void>(); const releaseSchedule = deferred<void>();
  state.schedule = () => { scheduleStarted.resolve(); return releaseSchedule.promise; };
  const inFlight = api.refreshLocalShiftReminders();
  await scheduleStarted.promise;
  const cancellation = api.clearLocalShiftReminders();
  releaseSchedule.resolve();
  await Promise.all([inFlight, cancellation]);
  assert.equal(scheduled.size, 0, "cancellation must run after a native schedule already in progress");
});

test("a newer account/workspace refresh wins over an old response", async () => {
  const { api, state, scheduled } = await harness();
  const response = deferred<any>(); const started = deferred<void>();
  state.shiftRequest = () => { started.resolve(); return response.promise; };
  const stale = api.refreshLocalShiftReminders();
  await started.promise;
  state.user = { id: "employee-b" }; state.token = "session-b";
  state.shift = { ...state.shift, userId: "employee-b", companyId: "new-office", startTime: "10:00" };
  state.shiftRequest = null;
  await api.refreshLocalShiftReminders();
  response.resolve({ ...state.shift, userId: "employee-a", startTime: "08:00" });
  await stale;
  const notice = [...scheduled.values()][0];
  assert.equal(scheduled.size, 1);
  assert.equal(notice.content.data.userId, "employee-b");
  assert.equal(notice.trigger.date.toISOString(), "2026-12-01T04:45:00.000Z");
});

test("offline refresh preserves the current backup; native cancellation failure is retryable", async () => {
  const { api, state, scheduled } = await harness();
  await api.refreshLocalShiftReminders();
  state.shiftRequest = async () => { throw new Error("offline"); };
  await assert.rejects(api.refreshLocalShiftReminders(), /offline/);
  assert.equal(scheduled.size, 1);
  state.cancelFails = true;
  await assert.rejects(api.clearLocalShiftReminders(), /native cancellation failed/);
  state.cancelFails = false;
  await api.clearLocalShiftReminders();
  assert.equal(scheduled.size, 0);
});

test("notification checkout taps require a matching signed-in account", async () => {
  const { api, state } = await harness();
  const navigations: any[] = [];
  const tap = async (owner: string) => {
    state.response = { actionIdentifier: "checkout", notification: { request: { content: { data: { screen: "attendance", userId: owner } } } } };
    const dispose = await api.installEmployeeNotificationTapHandler((...args: any[]) => navigations.push(args));
    dispose();
  };
  await tap("employee-b");
  assert.equal(navigations.length, 0);
  state.token = null;
  await tap("employee-a");
  assert.equal(navigations.length, 0);
  state.token = "session-a";
  await tap("employee-a");
  assert.deepEqual(navigations, [["attendance", "checkout"]]);
});

test("overnight checkout reminders anchor after-midnight check-ins to the previous shift", async () => {
  for (const [now, checkedIn, expected] of [
    ["2026-11-30T19:30:00Z", "2026-11-30T19:00:00Z", "2026-12-01T00:40:00.000Z"],
    ["2026-11-30T14:30:00Z", "2026-11-30T14:00:00Z", "2026-12-01T00:40:00.000Z"],
  ]) {
    const { api, state, scheduled } = await harness(now);
    state.shift = { ...state.shift, startTime: "21:00", endTime: "06:00" };
    state.status = { active: { timestamp: checkedIn }, records: [{ type: "checkin" }] };
    await api.refreshLocalShiftReminders();
    assert.equal(scheduled.size, 1);
    const reminder = [...scheduled.values()][0];
    assert.equal(reminder.trigger.date.toISOString(), expected);
    assert.equal(reminder.content.data.intent, "checkout");
  }
});

test("logout and invalid-session cleanup retire reminders and trackers without creating checkout", async () => {
  const events: string[] = [];
  const react = {
    createContext: () => ({ Provider: "provider" }), createElement: (_type: any, props: any) => ({ props }),
    useState: (value: any) => [value, () => {}], useEffect: () => {}, useCallback: (fn: any) => fn, useRef: (value: any) => ({ current: value }),
  };
  const auth = await loadModule("contexts/AuthContext.tsx", {
    react, "react/jsx-runtime": { jsx: (_type: any, props: any) => ({ props }) },
    "react-native": { AppState: {} }, "expo-constants": {},
    "@/lib/attendance-background": { stopAttendanceGeofence: async () => { events.push("stop-geofence"); } },
    "@/lib/field-tracking/tracking/tracker": { stopFieldTrackingForSignOut: async () => { events.push("stop-tracker"); throw new Error("native service unavailable"); } },
    "@/lib/employee-notifications": { clearLocalShiftReminders: async () => { events.push("clear-reminders"); }, unregisterEmployeePushNotifications: async () => {} },
    "@/lib/storage": { getCurrentUser: async () => ({ id: "employee-a" }), getApiToken: async () => "expired", logoutUser: async () => { events.push("remove-session"); } },
    "@/lib/attendance-api": { logoutApiSession: async () => {}, getAuthenticatedApiUser: async () => { throw new Error("expired session"); }, isApiSessionInvalidError: () => true },
  });
  const { value } = auth.AuthProvider({ children: null }).props;
  await value.logout();
  assert.deepEqual(events, ["clear-reminders", "stop-tracker", "stop-geofence", "remove-session", "clear-reminders"]);
  events.length = 0;
  await value.refreshSession();
  assert.deepEqual(events, ["clear-reminders", "stop-tracker", "stop-geofence", "remove-session", "clear-reminders"]);
});

test('numeric and Dolibarr aliases open the same owner checkout flow', async () => {
  const { api, state } = await harness();
  state.user = { id: 'dolibarr_51' };
  state.response = { actionIdentifier: 'checkout', notification: { request: { content: { data: { screen: 'attendance', userId: '51' } } } } };
  const calls: string[] = [];
  const dispose = await api.installEmployeeNotificationTapHandler((screen: string) => calls.push(screen));
  assert.deepEqual(calls, ['attendance']);
  dispose();
});

test("local shift reminders accept canonical aliases but reject another account", async () => {
  const { api, state, scheduled } = await harness();
  state.user = { id: "dolibarr_51" };
  state.shift.userId = "51";
  await api.refreshLocalShiftReminders();
  assert.equal(scheduled.size, 1);
  state.shift.userId = "52";
  await api.refreshLocalShiftReminders();
  assert.equal(scheduled.size, 0);
});
