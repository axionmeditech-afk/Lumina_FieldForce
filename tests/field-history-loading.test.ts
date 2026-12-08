import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import test from "node:test";
import { loadDailyHistory } from "../lib/field-tracking/admin/history-loader";
import { createRequestGate } from "../lib/field-tracking/admin/request-gate";
import { FieldRequestError } from '../lib/field-tracking/request-error';
import { isTrackingCalendar } from '../lib/field-tracking/admin/history-calendar';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
const daily = (id = "new") => ({ points: [{ pointId: id, routeEligible: true }], attendance: [{ type: "checkin", capturedAt: "2026-12-02T04:00:00Z" }], kpis: { distanceMetres: 42 }, coverage: { complete: true } });
const calendar = { days: [{ date: "2026-12-02", distanceMetres: 42 }], coverage: { complete: true } };

test('explicit route access rejection clears cached routes, attendance, calendar and roster', async () => {
  for (const status of [401, 403]) {
    const h=harness(); await h.render().refresh();
    h.setDaily(async()=>{throw new FieldRequestError('fixture access rejection',status);});
    await h.render().refresh(true);
    assert.equal(h.render().points.length,0);
    assert.equal(h.render().attendanceEvents.length,0);
    assert.equal(h.render().calendarDays.length,0);
    assert.equal(h.render().kpis,null);
    assert.equal(h.render().employee,null);
    assert.equal(h.render().employees.length,0);
    assert.equal(h.render().showingDirectory,true);
    assert.match(h.render().error,/sign in|access/i);
  }
});

test('calendar access rejection invalidates a late daily success from the same refresh', async () => {
  const h=harness(); await h.render().refresh();
  const pending=deferred<any>(); h.setDaily(()=>pending.promise);
  h.setCalendar(async()=>{throw new FieldRequestError('fixture denied',403);});
  const refresh=h.render().refresh(true); await settle();
  pending.resolve(daily('late-private-point')); await refresh;
  assert.equal(h.render().points.length,0); assert.equal(h.render().employee,null);
});

test('roster denial cannot fall back to previously cached workspace members', async () => {
  const h=harness(); await h.render().refresh();
  h.setRoster(async()=>{throw new FieldRequestError('fixture denied',403);});
  await h.render().refresh(true);
  assert.equal(h.render().employees.length,0);
  assert.equal(h.render().points.length,0);
});

test('malformed calendar responses retain prior days with an explicit failure and do not break daily history', async () => {
  for(const body of [{}, {days:null}, {days:[null]}, {days:[],availability:{}}, {days:[{date:'2026-12-02',visitTotal:{}}]}]) {
    const h=harness(); await h.render().refresh();
    h.setCalendar(async()=>body); await h.render().refresh(true);
    assert.equal(h.render().calendarState,'unavailable');
    assert.equal(h.render().calendarDays[0].date,'2026-12-02');
    assert.match(h.render().calendarError,/invalid/i);
    assert.equal(h.render().kpiState,'ready');
  }
});

test('a removed selected employee never silently switches to another person on refresh', async () => {
  const h = harness(); await h.render().refresh();
  assert.equal(h.render().employee.employeeId, '51');
  h.calls.length = 0;
  h.setDirectory(() => ({ employees: [{ employee_id: '52', company_id: 'office', name: '52' }] }));
  await h.render().refresh(true);
  assert.equal(h.render().employee, null);
  assert.equal(h.render().points.length, 0);
  assert.equal(h.render().attendanceEvents.length, 0);
  assert.equal(h.render().kpis, null);
  assert.equal(h.render().showingDirectory, true);
  assert.match(h.render().error, /no longer.*roster/i);
  assert.equal(h.calls.some(url => url.includes('/52/daily?')), false);
  await h.render().refresh();
  assert.match(h.render().error, /no longer.*roster/i);
  h.render().selectEmployee('52', 'office'); await settle();
  assert.equal(h.render().employee.employeeId, '52');
  assert.equal(h.render().error, null);
});

test('empty roster or same ID in another workspace clears selected-day evidence', async () => {
  for (const employees of [[], [{ employee_id: '51', company_id: 'other-office', name: '51' }]]) {
    const h = harness(); await h.render().refresh();
    h.setDirectory(() => ({ employees })); await h.render().refresh(true);
    assert.equal(h.render().showingDirectory, true);
    assert.equal(h.render().employee, null);
    assert.equal(h.render().points.length, 0);
    assert.equal(h.render().calendarDays.length, 0);
    assert.match(h.render().error, /no longer.*roster/i);
  }
});

test('late history from before a removal cannot restore cleared employee evidence', async () => {
  const h = harness(); await h.render().refresh();
  const old = deferred<any>(); h.setDaily(() => old.promise);
  const pending = h.render().refresh(); await settle();
  h.render().selectDate('2026-12-01');
  h.setDirectory(() => ({ employees: [] })); await settle();
  old.resolve(daily('obsolete')); await pending; await settle();
  assert.equal(h.render().employee, null);
  assert.equal(h.render().points.length, 0);
  assert.equal(h.render().showingDirectory, true);
});

// Run the actual hook with hook storage and transport adapters; no app/backend records.
function harness(loadInitialHistory = true, options: {bases?:string[];unreachableBase?:string;token?:string|null} = {}) {
  const slots: any[] = []; let cursor = 0;
  let now = Date.now();
  let day = '2026-12-02';
  class TestDate extends Date { static now() { return now; } }
  const calls: string[] = [];
  let healthCalls = 0;
  let rosterResponse = async (): Promise<any> => ({ items: [] });
  let dailyResponse: (url: string) => Promise<any> = async () => daily();
  let calendarResponse: (url: string) => Promise<any> = async () => calendar;
  let directoryResponse = () => ({ employees: ['51', '52'].map(id => ({ employee_id: id, company_id: 'office', name: id })) });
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
    "../api": { getFieldHealth: async () => { healthCalls++; return { apiReachable: true }; } },
    "@/lib/storage": { getApiToken: async () => options.token === undefined ? "test-token" : options.token },
    "@/lib/attendance-api": { getPreferredApiBaseUrlCandidates: async () => options.bases || ["/api"] },
    "@/lib/ist-time": { toMumbaiDateKey: () => day },
    "../live-health": { deriveLiveTrackingStatus: () => "live" },
    "./request-gate": { createRequestGate },
    "./history-loader": { loadDailyHistory },
    "./history-request": {} as any,
    "./history-calendar": { isTrackingCalendar },
  };
  const module = { exports: {} as any };
  const context = {
    module, exports: module.exports, Date: TestDate, Error, Promise, AbortController, setTimeout, clearTimeout,
    require: (name: string) => { if (!(name in adapters)) throw Error("Unexpected import " + name); return adapters[name]; },
    fetch: async (url: string) => {
      calls.push(url);
      if(options.unreachableBase && url.startsWith(options.unreachableBase+'/')) throw Error('fixture host offline');
      let body: any;
      if (url.includes("/calendar?")) body = await calendarResponse(url);
      else if (url.includes("/daily?")) body = await dailyResponse(url);
      else if (url.includes("/users")) body = await rosterResponse();
      else if (url.includes("/employees")) body = directoryResponse();
      else throw Error("Unexpected URL " + url);
      return { ok: true, json: async () => body };
    },
  };
  const readerModule={exports:{} as any};
  runInNewContext(transformSync(readFileSync('lib/field-tracking/admin/history-request.ts','utf8'),{loader:'ts',format:'cjs'}).code,{
    ...context,module:readerModule,exports:readerModule.exports,require:()=>({FieldRequestError}),
  });
  adapters['./history-request']=readerModule.exports;
  runInNewContext(transformSync(readFileSync("lib/field-tracking/admin/useLiveRoute.ts", "utf8"), { loader: "ts", format: "cjs" }).code, context);
  const render = () => { cursor = 0; return module.exports.useLiveRoute("office", false, loadInitialHistory); };
  return { render, calls, setToken:(token:string|null)=>{options.token=token;}, healthCalls: () => healthCalls, foreground: (active:boolean) => { adapters['react-native'].AppState.currentState=active?'active':'background'; }, setDay: (value:string) => { day=value; now+=86_400_000; }, setDirectory: (fn: typeof directoryResponse) => { directoryResponse = fn; }, setRoster: (fn: typeof rosterResponse) => { rosterResponse = fn; }, advance: (ms: number) => { now += ms; }, setDaily: (fn: typeof dailyResponse) => { dailyResponse = fn; }, setCalendar: (fn: typeof calendarResponse) => { calendarResponse = fn; } };
}

test('actual history hook recovers directory and selected-day reads on the configured secondary',async()=>{
  const h=harness(true,{bases:['/primary','/secondary'],unreachableBase:'/primary'});
  await h.render().refresh();
  assert.equal(h.render().kpiState,'ready');assert.equal(h.render().error,null);
  assert.equal(h.calls.filter(url=>url.startsWith('/primary/')).length,2);
  assert(h.calls.some(url=>url.startsWith('/secondary/')&&url.includes('/daily?')));
  assert(h.calls.some(url=>url.startsWith('/secondary/')&&url.includes('/calendar?')));
});

test('missing session clears previously loaded tracking without making authenticated history requests',async()=>{
  const h=harness();await h.render().refresh();h.calls.length=0;h.setToken(null);
  await h.render().refresh(true);
  assert.equal(h.render().points.length,0);assert.equal(h.render().employees.length,0);
  assert.match(h.render().error,/sign in/i);assert.equal(h.calls.length,0);
});

test('Today rolls into the new calendar month and clears old-day metrics before new data arrives', async () => {
  const h = harness(); h.setDay('2026-12-31'); await h.render().refresh();
  const pending = deferred<any>(); h.setDaily(() => pending.promise);
  h.setDay('2027-01-01'); const refresh = h.render().refresh(); await settle();
  assert.equal(h.render().selectedDate, '2027-01-01');
  assert.equal(h.render().calendarMonth, '2027-01');
  assert.equal(h.render().points.length, 0); assert.equal(h.render().kpis, null);
  pending.resolve(daily('new-year')); await refresh;
  assert.equal(h.render().points[0].pointId, 'new-year');
  assert(h.calls.some(url => url.includes('date=2027-01-01')));
  assert(h.calls.some(url => url.includes('month=2027-01')));
});

test('explicit history stays selected across midnight, and choosing Today resumes date following', async () => {
  const h = harness(); await h.render().refresh();
  h.render().selectDate('2026-12-01'); await settle();
  h.setDay('2026-12-03'); await h.render().refresh();
  assert.equal(h.render().selectedDate, '2026-12-01');
  h.render().selectDate('2026-12-03'); await settle();
  h.setDay('2026-12-04'); await h.render().refresh();
  assert.equal(h.render().selectedDate, '2026-12-04');
});

test('late previous-day responses cannot overwrite a new-day route after midnight', async () => {
  const h = harness(); const old = deferred<any>();
  h.setDaily(url => url.includes('date=2026-12-02') ? old.promise : Promise.resolve(daily('new-day')));
  const previous = h.render().refresh(); await settle();
  h.setDay('2026-12-03'); await h.render().refresh();
  old.resolve(daily('old-day')); await previous;
  assert.equal(h.render().selectedDate, '2026-12-03');
  assert.equal(h.render().points[0].pointId, 'new-day');
});

test('explicitly keeping yesterday after midnight does not silently switch that selection to Today', async () => {
  const h = harness(); await h.render().refresh();
  h.setDay('2026-12-03'); h.render().selectDate('2026-12-02');
  await h.render().refresh();
  assert.equal(h.render().selectedDate, '2026-12-02');
});

test('resuming the picker after midnight updates Today without requiring a background timer or hidden history requests', async () => {
  const h = harness(false); await h.render().refresh();
  const before = h.calls.length;
  h.foreground(false); h.setDay('2026-12-03'); await h.render().refresh();
  assert.equal(h.calls.length, before);
  assert.equal(h.render().selectedDate, '2026-12-02');
  h.foreground(true); await h.render().refresh();
  assert.equal(h.render().selectedDate, '2026-12-03');
  assert.equal(h.render().showingDirectory, true);
  assert.equal(h.calls.filter(url => /\/daily\?|\/calendar\?/.test(url)).length, 0);
});

test('employee picker refreshes the roster without downloading an unselected route or calendar', async (t) => {
  const eager = harness(); await eager.render().refresh();
  assert.equal(eager.calls.length + eager.healthCalls(), 5);
  const h = harness(false);
  await h.render().refresh();
  assert.equal(h.render().employees.length, 2);
  assert.equal(h.render().showingDirectory, true);
  assert.equal(h.calls.filter(url => /\/daily\?|\/calendar\?/.test(url)).length, 0);
  assert.equal(h.healthCalls(), 0, 'Map-provider health is not needed on the picker');
  t.diagnostic(`Initial request work: eager=${eager.calls.length + eager.healthCalls()}, picker=${h.calls.length + h.healthCalls()}`);
  await h.render().refresh();
  assert.equal(h.calls.length, 3, 'Two directory reads and one cached roster read');
  h.render().selectEmployee('52', 'office'); await settle();
  assert.equal(h.render().showingDirectory, false);
  assert.equal(h.healthCalls(), 1);
  assert(h.calls.some(url => url.includes('/employees/52/daily?')));
  assert(!h.calls.some(url => url.includes('/employees/51/daily?')));
});

test('returning to the picker invalidates a delayed route without restarting hidden history work', async () => {
  const h = harness(false); await h.render().refresh();
  const pending = deferred<any>(); h.setDaily(() => pending.promise);
  h.render().selectEmployee('52', 'office'); await settle();
  h.render().showDirectory(); await settle();
  const requests = h.calls.filter(url => /\/daily\?|\/calendar\?/.test(url)).length;
  pending.resolve(daily('late-hidden')); await settle();
  await h.render().refresh();
  assert.equal(h.render().showingDirectory, true);
  assert.equal(h.render().points.length, 0);
  assert.equal(h.calls.filter(url => /\/daily\?|\/calendar\?/.test(url)).length, requests);
});

test('one invalid device timestamp does not hide the assigned roster and is marked as unverified health', async () => {
  const h = harness(false);
  h.setDirectory(() => ({ employees: [
    { employee_id: '51', company_id: 'office', name: 'Bad clock', captured_at: 'not-a-date', heartbeat_at: 'not-a-date' },
    { employee_id: '52', company_id: 'office', name: 'Valid clock', captured_at: '2026-12-02T04:00:00Z' },
  ] }));
  await h.render().refresh();
  assert.equal(h.render().employees.length, 2);
  assert.equal(h.render().error, null);
  const invalid = h.render().employees.find((employee:any) => employee.employeeId === '51');
  assert.equal(invalid.heartbeatAt, null);
  assert.match(invalid.runtimeError, /timestamp/i);
  assert.equal(h.render().employees.find((employee:any) => employee.employeeId === '52').runtimeError, null);
});

test('reading the latest point does not copy a large historical route on every render', async () => {
  const h = harness(); await h.render().refresh();
  const points = h.render().points;
  for (let index = 0; index < 50_000; index++) points.push({ pointId: String(index), routeEligible: true });
  let visited = 0;
  points[Symbol.iterator] = function* () { for (let index = 0; index < this.length; index++) { visited++; yield this[index]; } };
  assert.equal(h.render().latest.pointId, '49999');
  assert.equal(h.render().latest.pointId, '49999');
  assert.equal(visited, 0, 'A clock/state render must not duplicate all route points to find the last fix');
  assert.equal(points[0].pointId, 'new');
});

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
  assert.match(after.calendarError, /could not be reached/);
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
