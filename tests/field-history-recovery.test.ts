import assert from "node:assert/strict";
import test from "node:test";
import { registerFieldTrackingRoutes } from "../server/routes/field-tracking.routes";
import { limitHistoryRows } from "../server/services/history-completeness";

function harness() {
  const handlers = new Map<string, any>();
  const calls: { sql: string; params: any[] }[] = [];
  let failIdentity = false;
  const pool: any = {
    query: async (sql: string, params: any[]) => {
      if (sql.includes("lff_identity_resolutions")) return [[]];
      if (failIdentity) throw Error("identity lookup unavailable");
      if (sql.includes("nmy5_user")) return [[{ rowid: 51, email: "worker@example.com" }]];
      if (sql.includes("lff_users")) return [[{ id: "old-app", email: "worker@example.com" }]];
      if (sql.includes("lff_access_requests")) return [[{ id: "req", email: "worker@example.com" }]];
      throw Error("Unexpected identity query");
    },
    execute: async (sql: string, params: any[]) => {
      calls.push({ sql, params });
      assert.equal(params[0], "office");
      assert.ok(params.includes("old-app"));
      assert.ok(params.includes("access_req"));
      assert.ok(params.includes("51"));
      assert.ok(params.includes("dolibarr_51"));
      assert.doesNotMatch(sql, /REPLACE\(LOWER/);
      if (sql.includes("GROUP BY date")) return [[{ date: "2026-12-01", pointCount: 150000 }]];
      if (sql.includes("SELECT DISTINCT")) return [[]];
      if (sql.includes("SELECT COUNT(*)")) return [[{ total: 2 }]];
      if (sql.includes("FROM lff_tracking_points")) return [[
        { session_id: "old-session", sequence_no: 1, latitude: 23, longitude: 72, accuracy: 8, speed: 2, captured_at: "2026-12-01T04:00:00Z", route_eligible: 1 },
        { session_id: "new-session", sequence_no: 1, latitude: 24, longitude: 73, accuracy: 8, speed: 2, captured_at: "2026-12-01T05:00:00Z", route_eligible: 1 },
      ]];
      if (sql.includes("FROM lff_attendance")) return [[{ type: "checkin", captured_at: "2026-12-01T04:00:00Z" }]];
      if (sql.includes("FROM lff_place_assignments")) return [[]];
      throw Error("Unexpected route query");
    },
  };
  pool.getConnection = async () => ({
    query: async () => [[{ snapshot: new Date() }]], beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, execute: pool.execute,
  });
  registerFieldTrackingRoutes({
    get: (path: string, ...args: any[]) => handlers.set(path, args.at(-1)), post: () => {}, delete: () => {},
  } as any, {
    requireAuth: (_req, _res, next) => next(), isMySqlStateEnabled: () => true, getMySqlPool: async () => pool,
    resolveRequestCompanyId: async () => "office", getRequestUser: () => ({ companyId: "office" }), findActiveAttendance: async () => null,
  });
  return { calls, fail: () => { failIdentity = true; },
    request: async (kind: string, role = "manager", companyId = "office", extra: Record<string, string> = {}) => {
      let status = 200, body: any;
      const res = { status: (code: number) => { status = code; return res; }, json: (data: any) => { body = data; return res; } };
      await handlers.get("/api/field-tracking/employees/:employeeId/" + kind)(
        { auth: { role, sub: "manager" }, params: { employeeId: "51" },
          query: { companyId, date: "2026-12-01", month: "2026-12", tzOffsetMinutes: "330", ...extra } }, res);
      return { status, body };
    },
  };
}
test("daily and calendar recover historical routes, attendance and visits within the authorized workspace", async () => {
  const h = harness();
  const daily = await h.request("daily");
  assert.equal(daily.status, 200);
  assert.equal(daily.body.points.length, 2);
  assert.equal(daily.body.attendance.length, 1);
  assert.equal(daily.body.kpis.distanceMetres, 0, "different historical sessions must not become a fictitious route");
  assert.equal(daily.body.coverage.complete, true);
  assert.equal(daily.body.coverage.returnedRawPoints, 2);
  const calendar = await h.request("calendar");
  assert.equal(calendar.body.days.length, 1);
  assert.equal(calendar.body.coverage.complete, true);
  assert.match(h.calls[0].sql, /LIMIT 30001/);
  assert.match(h.calls[3].sql, /LIMIT 120001/);
});
test("history refuses unauthorized workspaces and identity lookup failures rather than showing false no-data", async () => {
  const h = harness();
  assert.equal((await h.request("daily", "employee")).status, 403);
  assert.equal((await h.request("daily", "manager", "other")).status, 403);
  assert.equal(h.calls.length, 0);
  h.fail();
  assert.equal((await h.request("daily")).status, 503);
  assert.equal(h.calls.length, 0);
});
test("lookahead distinguishes exactly-at-limit from a truly truncated route", () => {
  assert.equal(limitHistoryRows([1, 2], 2).coverage.complete, true);
  const result = limitHistoryRows([1, 2, 3], 2);
  assert.deepEqual(result.rows, [1, 2]);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.reason, "point_limit");
  assert.equal(result.coverage.returnedRawPoints, 2);
});

test("calendar groups points once instead of scanning a full month for every day", async () => {
  const { groupHistoryByDate } = await import("../server/services/history-completeness");
  const points = Array.from({ length: 120000 }, (_, i) => ({ day: String(i % 30), sequence: i }));
  let classifications = 0;
  const days = groupHistoryByDate(points, (point) => { classifications++; return point.day; });
  assert.equal(classifications, 120000);
  assert.equal([...days.values()].reduce((total, day) => total + day.length, 0), 120000);
  assert.equal(days.size, 30);
  assert.equal(days.get("0")![1].sequence, 30);
});

test("daily route exposes page metadata and raw evidence only when requested", async () => {
  const h = harness(); const result = await h.request("daily", "manager", "office", { pageSize: "2000" });
  assert.equal(result.status, 200); assert.equal(result.body.pagination.total, 2);
  assert.equal(result.body.pagination.nextCursor, null); assert.equal(result.body.rawPoints.length, 2);
  assert.equal(result.body.coverage.complete, true);
  assert.equal((await h.request("daily", "employee", "office", { pageSize: "2000" })).status, 403);
  assert.equal((await h.request("daily", "manager", "other", { pageSize: "2000" })).status, 403);
  assert.equal((await h.request("daily", "manager", "office", { pageSize: "100000" })).status, 400);
});

test("calendar availability covers high-volume months without transferring or truncating raw points", async () => {
  const h = harness(); const result = await h.request("calendar", "manager", "office", { summary: "availability" });
  assert.deepEqual(result.body.availability, [{ date: "2026-12-01", pointCount: 150000 }]);
  assert.equal(result.body.days.length, 0); assert.equal(result.body.coverage.complete, true);
  assert.equal(h.calls.length, 3); assert.ok(h.calls.every((call) => !call.sql.includes("LIMIT")));
});
