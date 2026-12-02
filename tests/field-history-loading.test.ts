import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import test from "node:test";
import { loadDailyHistory } from "../lib/field-tracking/admin/history-loader";
import { createRequestGate } from "../lib/field-tracking/admin/request-gate";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
const daily = (id = "new") => ({ points: [{ pointId: id, routeEligible: true }], attendance: [{ type: "checkin", capturedAt: "2026-12-02T04:00:00Z" }], kpis: { distanceMetres: 42 }, coverage: { complete: true } });
const calendar = { days: [{ date: "2026-12-02", distanceMetres: 42 }], coverage: { complete: true } };

// Run the actual hook with hook storage and transport adapters; no app/backend records.
function harness() {
  const slots: any[] = []; let cursor = 0;
  let now = Date.now();
  class TestDate extends Date { static now() { return now; } }
  const calls: string[] = [];
  let rosterResponse = async (): Promise<any> => ({ items: [] });
  let dailyResponse: (url: string) => Promise<any> = async () => daily();
  let calendarResponse: (url: string) => Promise<any> = async () => calendar;
  const adapters: Record<string, any> = {
    react: {
      useState: (initial: any) => {
        const index = cursor++;
        if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
        return [slots[index], (value: any) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
      },
      useRef: (initial: any) => { const index = cursor++; return slots[index] ??= { current: initial }; },
      useCallback: (fn: any) => fn, useEffect: () => {},
    },
    "react-native": { AppState: { currentState: "active" } },
    "expo-router": { useIsFocused: () => true },
    "./visible-polling": {},
    "../api": { getFieldHealth: async () => ({ apiReachable: true }) },
    "@/lib/storage": { getApiToken: async () => "test-token" },
    "@/lib/attendance-api": { getApiBaseUrlCandidates: async () => ["/api"] },
    "@/lib/ist-time": { toMumbaiDateKey: () => "2026-12-02" },
    "../live-health": { deriveLiveTrackingStatus: () => "live" },
    "./request-gate": { createRequestGate },
    "./history-loader": { loadDailyHistory },
  };
  const module = { exports: {} as any };
  runInNewContext(transformSync(readFileSync("lib/field-tracking/admin/useLiveRoute.ts", "utf8"), { loader: "ts", format: "cjs" }).code, {
    module, exports: module.exports, Date: TestDate, Error, Promise, AbortController, setTimeout, clearTimeout,
    require: (name: string) => { if (!(name in adapters)) throw Error("Unexpected import " + name); return adapters[name]; },
    fetch: async (url: string) => {
      calls.push(url);
      let body: any;
      if (url.includes("/calendar?")) body = await calendarResponse(url);
      else if (url.includes("/daily?")) body = await dailyResponse(url);
      else if (url.includes("/users")) body = await rosterResponse();
      else if (url.includes("/employees")) body = { employees: ["51", "52"].map((id) => ({ employee_id: id, company_id: "office", name: id })) };
      else throw Error("Unexpected URL " + url);
      return { ok: true, json: async () => body };
    },
  });
  const render = () => { cursor = 0; return module.exports.useLiveRoute("office"); };
  return { render, calls, setRoster: (fn: typeof rosterResponse) => { rosterResponse = fn; }, advance: (ms: number) => { now += ms; }, setDaily: (fn: typeof dailyResponse) => { dailyResponse = fn; }, setCalendar: (fn: typeof calendarResponse) => { calendarResponse = fn; } };
}

test("daily route renders before slow calendar and remains usable after calendar failure", async () => {
  const h = harness(); const pending = deferred<any>();
  h.setCalendar(() => pending.promise);
  const refresh = h.render().refresh();
  await settle();
  const before = h.render();
  pending.reject(Error("Calendar unavailable"));
  await refresh;
  assert.equal(before.points[0]?.pointId, "new", "daily data must not wait for monthly history");
  assert.equal(before.kpiState, "ready");
  const after = h.render();
  assert.equal(after.connectionState, "live");
  assert.equal(after.calendarState, "unavailable");
  assert.match(after.calendarError, /Calendar unavailable/);
  assert.equal(after.error, null);
});

test("calendar success survives daily failure and retry restores the day", async () => {
  const h = harness(); h.setDaily(async () => { throw Error("Daily unavailable"); });
  await h.render().refresh();
  assert.equal(h.render().calendarState, "ready");
  assert.equal(h.render().calendarDays.length, 1);
  assert.equal(h.render().kpiState, "unavailable");
  assert.equal(h.render().connectionState, "offline");
  h.setDaily(async () => daily());
  await h.render().refresh(true);
  assert.equal(h.render().kpiState, "ready");
  assert.equal(h.render().error, null);
});

test("date selection reuses fresh roster and calendar while manual refresh bypasses caches", async () => {
  const h = harness(); await h.render().refresh();
  h.render().selectDate("2026-12-01"); await settle();
  assert.equal(h.calls.filter((url) => url.includes("/users")).length, 1);
  assert.equal(h.calls.filter((url) => url.includes("/calendar?")).length, 1);
  assert.equal(h.calls.filter((url) => url.includes("/daily?")).length, 2);
  await h.render().refresh(true);
  assert.equal(h.calls.filter((url) => url.includes("/users")).length, 2);
  assert.equal(h.calls.filter((url) => url.includes("/calendar?")).length, 2);
});

test("late route and calendar from previous employee cannot replace the current selection", async () => {
  const h = harness(); const oldDay = deferred<any>(); const oldMonth = deferred<any>();
  h.setDaily((url) => url.includes("/51/") ? oldDay.promise : Promise.resolve(daily("employee-52")));
  h.setCalendar((url) => url.includes("/51/") ? oldMonth.promise : Promise.resolve(calendar));
  const first = h.render().refresh(); await settle();
  h.render().selectEmployee("52", "office"); await settle();
  oldDay.resolve(daily("employee-51")); oldMonth.reject(Error("Obsolete calendar failure"));
  await first; await settle();
  assert.equal(h.render().employee.employeeId, "52");
  assert.equal(h.render().points[0]?.pointId, "employee-52");
  assert.equal(h.render().calendarState, "ready");
  assert.equal(h.render().calendarError, null);
});

test("cached history expires despite frequent reads so late offline uploads can appear", async () => {
  const h = harness(); await h.render().refresh();
  h.render().selectDate("2026-12-01"); await settle();
  for (let i = 0; i < 3; i++) { h.advance(15_000); await h.render().refresh(); }
  assert.equal(h.calls.filter((url) => url.includes("/calendar?")).length, 1);
  assert.equal(h.calls.filter((url) => url.includes("daily?date=2026-12-01")).length, 1);
  h.advance(15_001); h.setDaily(async () => daily("late-offline-point"));
  await h.render().refresh();
  assert.equal(h.calls.filter((url) => url.includes("/calendar?")).length, 2);
  assert.equal(h.calls.filter((url) => url.includes("daily?date=2026-12-01")).length, 2);
  assert.equal(h.render().points[0]?.pointId, "late-offline-point");
});

test("refresh failure retains loaded evidence with an unavailable state instead of a false empty day", async () => {
  const h = harness(); await h.render().refresh();
  h.setDaily(async () => { throw Error("Network offline"); });
  h.setCalendar(async () => { throw Error("Network offline"); });
  await h.render().refresh(true);
  assert.equal(h.render().points[0]?.pointId, "new");
  assert.equal(h.render().attendanceEvents.length, 1);
  assert.equal(h.render().calendarDays.length, 1);
  assert.equal(h.render().kpiState, "unavailable");
  assert.equal(h.render().calendarState, "unavailable");
  assert.equal(h.render().connectionState, "offline");
});

test("partial monthly coverage does not mislabel a complete daily route", async () => {
  const h = harness();
  h.setCalendar(async () => ({ ...calendar, coverage: { complete: false } }));
  await h.render().refresh();
  assert.equal(h.render().historyWarning, null);
  assert.match(h.render().calendarWarning, /Partial calendar/);
  h.setDaily(async () => ({ ...daily(), coverage: { complete: false } }));
  await h.render().refresh(true);
  assert.match(h.render().historyWarning, /Partial route/);
});

test("initial roster failure is explicit instead of silently showing only checked-in users", async () => {
  const h = harness(); h.setRoster(async () => { throw Error("Roster offline"); });
  await h.render().refresh();
  assert.equal(h.render().connectionState, "offline");
  assert.match(h.render().error, /Roster/);
  assert.equal(h.render().employees.length, 0);
});

test("cached roster remains available on refresh failure with a warning that clears after recovery", async () => {
  const h = harness(); h.setRoster(async () => ({ items: [{ id: "roster-only", companyId: "office", name: "Offline worker" }] }));
  await h.render().refresh();
  h.setRoster(async () => { throw Error("Roster offline"); });
  await h.render().refresh(true);
  assert.equal(h.render().employees.length, 3);
  assert.match(h.render().rosterError, /previously loaded/);
  h.setRoster(async () => ({ items: [] }));
  await h.render().refresh(true);
  assert.equal(h.render().employees.length, 2);
  assert.equal(h.render().rosterError, null);
});
