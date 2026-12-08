import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createHash } from "node:crypto";
import express from "express";
import { registerAttendanceActionRoutes } from "../server/routes/attendance-actions.routes";
import { persistAttendanceTransition } from "../server/services/attendance-transition";
process.env.MYSQL_HOST = "";

async function harness() {
  const original: any = { id: "old-in", userId: "old-app", userName: "Test", companyId: "old",
    type: "checkin", timestamp: new Date(Date.now() - 3600000).toISOString(), deviceId: "device" };
  const rows: any[] = [original]; const broadcasts: any[] = [];
  let valid = false, fail = false;
  const app = express(); app.use(express.json());
  registerAttendanceActionRoutes(app, {
    requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: "51", role: "manager", deviceId: "device" }; next(); },
    parseCheckPayload: (req: any) => req.body, ensureUserMatch: () => true,
    getRequestUser: () => ({ name: "Test", companyIds: ["new"] }),
    resolveRequestCompanyId: async () => "new", listGeofencesForUserResolved: async () => [],
    resolveGeofenceStatus: () => ({ insideConfirmed: valid, inside: valid, activeZone: { companyId: "new", id: "zone" } }),
    MAX_LOCATION_ACCURACY_METERS: 120, MIN_LOCATION_SAMPLE_COUNT: 2, MAX_EVIDENCE_AGE_MS: 120000,
    parseIsoDate: (value: string) => new Date(value), isFreshDate: () => true,
    isMySqlStateEnabled: () => true,
    getAttendanceIdentity: async () => ({ canonicalId: "51", aliases: ["51", "dolibarr_51", "old-app"] }),
    findActiveAttendanceInMySql: async () => rows.at(-1)?.type === "checkin" ? rows.at(-1) : null,
    getAttendanceByIdFromMySql: async (id: string) => rows.find((row) => row.id === id),
    insertAttendanceInMySql: async (record: any) => { rows.push(record); },
    persistAttendanceTransition: async (records: any[]) => {
      let draft: any[] = [];
      const connection = { beginTransaction: async () => {}, commit: async () => { rows.push(...draft); },
        rollback: async () => { draft = []; } } as any;
      await persistAttendanceTransition(records, connection, async (record) => {
        draft.push(record); if (fail && record.type === "checkin") throw Error("second write failed");
      });
    },
    broadcastAttendanceUpdate: (record: any) => broadcasts.push(record),
    resolveDolibarrConfigForUser: async () => ({}), syncAttendanceWithDolibarr: async () => {},
  });
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert(address && typeof address !== "string");
  return { rows, broadcasts, valid: () => { valid = true; }, fail: () => { fail = true; },
    post: (type: string, requestId: string, extra: Record<string,unknown> = {}) => fetch("http://127.0.0.1:" + address.port + "/api/attendance/" + type, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        userId: "51", deviceId: "device", requestId, latitude: 23, longitude: 72, biometricVerified: true,
        locationAccuracyMeters: 10, locationSampleCount: 3, capturedAtClient: new Date().toISOString(), ...extra,
      }),
    }),
    close: () => { server.closeAllConnections(); server.close(); },
  };
}
test("rejected replacement check-in cannot close an existing shift; valid replacement commits a reviewable system close", async () => {
  const h = await harness();
  try {
    assert.equal((await h.post("checkin", "invalid")).status, 400);
    assert.equal(h.rows.length, 1);
    h.valid();
    assert.equal((await h.post("checkin", "valid")).status, 201);
    assert.equal(h.rows.length, 3);
    assert.equal(h.rows[1].actionSource, "workspace_change");
    assert.equal(h.rows[1].approvalStatus, "pending");
    assert.equal(h.rows[1].requiresReview, true);
    assert.equal(h.rows[2].companyId, "new");
    assert.equal(h.broadcasts.length, 2);
  } finally { h.close(); }
});
test("failed replacement insert rolls back both records and publishes no successful transition", async () => {
  const h = await harness();
  try {
    h.valid(); h.fail();
    assert.equal((await h.post("checkin", "failed")).status, 503);
    assert.equal(h.rows.length, 1);
    assert.equal(h.broadcasts.length, 0);
  } finally { h.close(); }
});
test("retry after identity transition returns the original record without writing another", async () => {
  const h = await harness();
  try {
    const id = createHash("sha256").update("old-app:checkout:retry").digest("hex");
    h.rows.push({ id, userId: "old-app", type: "checkout" });
    const result = await h.post("checkout", "retry");
    assert.equal(result.status, 200);
    assert.equal((await result.json()).id, id);
    assert.equal(h.rows.length, 2);
  } finally { h.close(); }
});

test('manual checkout rejects a stale shift binding and unbound evidence predating the new shift',async()=>{
  const h=await harness();
  try {
    const stale=await h.post('checkout','stale',{activeAttendanceId:'another-shift'});
    assert.equal(stale.status,409);assert.equal((await stale.json()).code,'ATTENDANCE_CHANGED');assert.equal(h.rows.length,1);
    assert.equal((await h.post('checkout','legacy',{capturedAtClient:new Date(Date.parse(h.rows[0].timestamp)-1000).toISOString()})).status,400);
    assert.equal(h.rows.length,1);
    assert.equal((await h.post('checkout','valid-close',{activeAttendanceId:'old-in'})).status,201);
    assert.equal(h.rows.length,2);
    h.rows.push({...h.rows[0],id:'new-shift'});
    assert.equal((await h.post('checkout','valid-close',{activeAttendanceId:'old-in'})).status,200);
    assert.equal(h.rows.length,3,'committed retry returns its receipt without closing a later shift');
  }finally{h.close();}
});
