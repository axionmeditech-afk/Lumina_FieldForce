import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

async function harness(at: string, attendance: any[] = []) {
  let now = Date.parse(at);
  class Clock extends Date { constructor(value: any = now) { super(value); } static now() { return now; } }
  const events = new Map<string, any>();
  const pushes: any[] = [];
  const errors: unknown[] = [];
  const reads: any[] = [];
  let interval: (() => void) | undefined;
  let accepted = true;
  let autoCloseCalls = 0;
  let beforeResolve: (() => void) | undefined;
  let beforeClaimCheck: (() => void) | undefined;
  let afterSend: (() => void) | undefined;
  const pool = {
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes('information_schema.COLUMNS')) return [[{ exists: 1 }]];
      if (sql.includes("SELECT id, type, timestamp FROM lff_attendance")) {
        reads.push(params);
        const aliases = params.slice(0, -3), [company, start, end] = params.slice(-3);
        return [attendance.filter((row) => aliases.includes(row.user_id) && row.company_id === company
          && row.timestamp >= start && row.timestamp <= end)];
      }
      if (sql.includes("SELECT id FROM lff_attendance_shift_events")) {
        if (sql.includes('claim_token=?')) {
          beforeClaimCheck?.();
          const event = events.get(params[0]);
          return [[event].filter(row=>row && row.token === params[1] && !row.sent && !row.cancelled && now-row.attempt<=120000)];
        }
        return [[...events.values()].filter((event) => event.company_id === params[0]
          && params.slice(1, -2).includes(event.user_id) && event.event_date === params.at(-2)
          && event.event_kind === params.at(-1)).slice(0, 1)];
      }
      if (sql.includes("SELECT id, company_id")) return [[...events.values()].filter((event) => !event.sent && !event.cancelled && (!event.attempt || now - event.attempt > 120000))];
      throw new Error("Unexpected query: " + sql);
    },
    execute: async (sql: string, params: any[] = []) => {
      if (sql.startsWith("CREATE") || sql.startsWith("ALTER")) return [{}];
      if (sql.startsWith("INSERT IGNORE")) {
        const [id, company_id, user_id, event_date, event_kind, details] = params;
        if (!events.has(id)) events.set(id, { id, company_id, user_id, event_date, event_kind, details });
      } else if (sql.includes("SET last_attempt_at")) {
        const event = events.get(params[1]);
        if (event.sent || event.cancelled || (event.attempt && now - event.attempt <= 120000)) return [{ affectedRows: 0 }];
        event.attempt = now; event.token=params[0];
      } else if (sql.includes('SET cancelled_at=NULL')) {
        const event=events.get(params[1]);
        if (event && !event.sent && event.cancelled) { event.cancelled=false; event.token=null; event.attempt=null; event.details=params[0]; }
      } else if (sql.includes('SET cancelled_at=NOW')) {
        for (const event of events.values()) {
          if (!event.sent && ((params.length === 1 && event.id === params[0]) ||
            (params.length >= 4 && event.company_id === params[0] && params.slice(1,-2).includes(event.user_id)
              && event.event_date === params.at(-2) && event.event_kind === params.at(-1)))) { event.cancelled=true; event.token=null; }
        }
      } else if (sql.includes("SET sent_at")) {
        for (const event of events.values()) {
          if ((params.length === 2 && event.id === params[0] && event.token === params[1] && !event.cancelled) ||
            (params.length >= 4 && event.company_id === params[0] && params.slice(1, -2).includes(event.user_id)
              && event.event_date === params.at(-2) && event.event_kind === params.at(-1))) event.sent = true;
        }
      } else throw new Error("Unexpected execute: " + sql);
      return [{ affectedRows: 1 }];
    },
  };
  const result = await build({
    entryPoints: ["server/services/attendance-shifts.ts"], bundle: true, write: false, platform: "node", format: "cjs",
    plugins: [{ name: "push-adapter", setup(builder) {
      builder.onResolve({ filter: /^\.\/push-notifications$/ }, () => ({ path: "./push-notifications", external: true }));
    } }],
  });
  const module = { exports: {} as any };
  runInNewContext(result.outputFiles[0].text, {
    module, exports: module.exports, Date: Clock,
    require: (name: string) => name === "node:crypto" ? { createHash,randomUUID } : {
      sendPushToUsers: async (_pool: any, input: any) => { pushes.push(input); afterSend?.(); return { delivered: accepted ? 1 : 0 }; },
    },
    console: { warn: (...args: any[]) => errors.push(args) },
    setInterval: (callback: () => void) => { interval = callback; return 1; }, clearInterval: () => {},
  });
  const shift = { userId: "dolibarr_51", companyId: "old", userName: "Test", timezone: "Asia/Kolkata",
    active: true, startTime: "09:00", endTime: "18:00", workingDays: [2],
    checkInReminderMinutes: 15, checkoutReminderMinutes: 10, autoCloseMinutes: 120 };
  module.exports.startAttendanceShiftScheduler(pool, async () => { beforeResolve?.(); return [{ ...shift }]; }, async () => { autoCloseCalls++; return null; });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  await flush();
  return { shift, events, pushes, reads, attendance, errors, autoCloseCalls: () => autoCloseCalls,
    accept: (value: boolean) => { accepted = value; },
    onResolve: (callback: () => void) => { beforeResolve = callback; },
    onClaimCheck: (callback: () => void) => { beforeClaimCheck=callback; },
    onSend: (callback: () => void) => { afterSend=callback; },
    tick: async (at: string) => { now = Date.parse(at); interval!(); await flush(); } };
}

test("server reminders wait until due, retry failed tickets, deduplicate ticks and target only the employee", async () => {
  const h = await harness("2026-12-01T03:44:00Z"); // 09:14 IST
  assert.equal(h.pushes.length, 0);
  h.accept(false);
  await h.tick("2026-12-01T03:45:00Z");
  assert.equal(h.pushes.length, 1);
  assert.deepEqual(Array.from(h.pushes[0].userIds), ["51", "dolibarr_51"]);
  assert.equal(h.pushes[0].payload.data.companyId, "old");
  assert.deepEqual(JSON.parse(h.pushes[0].payload.data.reminderKey), ["51", "old", "2026-12-01", "checkin_reminder"]);
  await h.tick("2026-12-01T03:46:00Z");
  assert.equal(h.pushes.length, 1);
  h.accept(true);
  await h.tick("2026-12-01T03:48:00Z");
  await h.tick("2026-12-01T03:49:00Z");
  assert.equal(h.pushes.length, 2);
  assert.equal(h.events.size, 1);
});

test("canonical check-in cancels missing-check-in reminder; checkout action and completed shift use both ID aliases", async () => {
  const h = await harness("2026-12-01T03:45:00Z", [
    { id: "in", user_id: "51", company_id: "old", type: "checkin", timestamp: "2026-12-01 03:30:00" },
  ]);
  assert.equal(h.pushes.length, 0);
  await h.tick("2026-12-01T12:40:00Z"); // 18:10 IST
  assert.equal(h.pushes.length, 1);
  assert.equal(h.pushes[0].payload.categoryId, "ATTENDANCE_CHECKOUT_CATEGORY");
  assert.equal(h.pushes[0].payload.data.intent, "checkout");
  h.attendance.push({ id: "out", user_id: "51", company_id: "old", type: "checkout", timestamp: "2026-12-01 12:41:00" });
  await h.tick("2026-12-01T14:31:00Z");
  assert.equal(h.autoCloseCalls(), 0);
  assert.deepEqual(h.errors, []);
});

test("changing numeric ID representation does not create a second reminder event", async () => {
  const h = await harness("2026-12-01T03:45:00Z");
  assert.equal(h.pushes.length, 1);
  h.shift.userId = "51";
  await h.tick("2026-12-01T03:48:00Z");
  assert.equal(h.pushes.length, 1);
  assert.equal(h.events.size, 1);
});

test('queued check-in reminder waits for an edited start time and uses the new schedule text',async () => {
  const h = await harness('2026-12-01T03:44:00Z');
  h.accept(false); await h.tick('2026-12-01T03:45:00Z');
  assert.equal(h.pushes.length,1);
  assert.equal(h.errors.length,1); h.errors.length=0; // Expected rejected push ticket.
  h.shift.startTime='10:00'; h.accept(true);
  await h.tick('2026-12-01T03:48:00Z');
  assert.equal(h.pushes.length,1,'old queued reminder must not send before the revised time');
  await h.tick('2026-12-01T04:45:00Z');
  assert.equal(h.pushes.length,2); assert.match(h.pushes[1].payload.body,/10:00/);
  assert.equal(h.events.size,1); assert.deepEqual(h.errors,[]);
});

test('pending reminders are withheld after disable, working-day removal or workspace reassignment',async () => {
  for (const mode of ['disabled','day','workspace']) {
    const h = await harness('2026-12-01T03:44:00Z');
    h.accept(false); await h.tick('2026-12-01T03:45:00Z');
    assert.equal(h.errors.length,1); h.errors.length=0;
    if (mode === 'disabled') h.shift.active=false;
    if (mode === 'day') h.shift.workingDays=[3];
    if (mode === 'workspace') { h.shift.companyId='new'; h.shift.startTime='10:00'; }
    h.accept(true); await h.tick('2026-12-01T03:48:00Z');
    assert.equal(h.pushes.length,1,mode); assert.deepEqual(h.errors,[]);
  }
});

test('queued checkout follows an extended end time and is cancelled after actual checkout',async () => {
  const h = await harness('2026-12-01T12:39:00Z',[
    { id:'in',user_id:'51',company_id:'old',type:'checkin',timestamp:'2026-12-01 03:30:00' },
  ]);
  h.accept(false); await h.tick('2026-12-01T12:40:00Z'); assert.equal(h.pushes.length,1);
  assert.equal(h.errors.length,1); h.errors.length=0;
  h.shift.endTime='19:00'; h.accept(true); await h.tick('2026-12-01T12:43:00Z');
  assert.equal(h.pushes.length,1);
  h.attendance.push({ id:'out',user_id:'51',company_id:'old',type:'checkout',timestamp:'2026-12-01 13:35:00' });
  await h.tick('2026-12-01T13:40:00Z'); assert.equal(h.pushes.length,1); assert.deepEqual(h.errors,[]);
});

test('delivery re-resolves edits and check-in committed after the scheduler scan',async () => {
  for (const mode of ['edit','checkin']) {
    const h = await harness('2026-12-01T03:44:00Z');
    let resolutions=0;
    h.onResolve(()=>{
      if (++resolutions !== 2) return;
      if (mode === 'edit') h.shift.startTime='10:00';
      else h.attendance.push({ id:'late-in',user_id:'51',company_id:'old',type:'checkin',timestamp:'2026-12-01 03:44:59' });
    });
    await h.tick('2026-12-01T03:45:00Z');
    assert.equal(h.events.size,1); assert.equal(h.pushes.length,0,mode); assert.deepEqual(h.errors,[]);
  }
});

test('an expired unsent reminder can revive after a later valid schedule edit, while accepted reminders stay deduplicated',async()=>{
  const h=await harness('2026-12-01T03:44:00Z');
  h.accept(false); await h.tick('2026-12-01T03:45:00Z');
  await h.tick('2026-12-01T12:31:00Z');
  const event=[...h.events.values()][0]; assert.equal(event.cancelled,true); assert(!event.sent);
  h.shift.endTime='20:00'; h.accept(true); await h.tick('2026-12-01T12:32:00Z');
  assert.equal(h.pushes.length,2); assert.equal(event.sent,true); assert.equal(event.cancelled,false);
  h.shift.endTime='21:00'; await h.tick('2026-12-01T12:35:00Z'); assert.equal(h.pushes.length,2);
});

test('cancelled or replaced reminder claims cannot send or acknowledge another attempt',async()=>{
  const cancelled=await harness('2026-12-01T03:44:00Z');
  cancelled.onClaimCheck(()=>{ const event=[...cancelled.events.values()][0]; event.cancelled=true; event.token=null; });
  await cancelled.tick('2026-12-01T03:45:00Z'); assert.equal(cancelled.pushes.length,0);
  const replaced=await harness('2026-12-01T03:44:00Z');
  replaced.onSend(()=>{ const event=[...replaced.events.values()][0]; event.token='new-worker-claim'; });
  await replaced.tick('2026-12-01T03:45:00Z'); assert.equal(replaced.pushes.length,1);
  assert(![...replaced.events.values()][0].sent,'late acknowledgement must not finalize another claim');
});
