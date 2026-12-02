import assert from "node:assert/strict";
import test from "node:test";
import { readTrackingPreview } from "../lib/field-tracking/tracking/preview";
test("fresh owner-scoped tracker fixes avoid redundant preview GPS requests, without relaxing action evidence", async () => {
  const now = Date.parse("2026-12-01T06:00:00Z");
  const session: any = { id: "shift", employeeId: "51", status: "active" };
  const point: any = { sessionId: "shift", capturedAt: new Date(now - 2000).toISOString(), routeEligible: true,
    latitude: 23, longitude: 72, accuracy: 10, speed: 2, heading: 90, mocked: false };
  const deps = { active: async () => session, latest: async () => point };
  let newGpsRequests = 0;
  for (let i = 0; i < 240; i++) {
    if (!await readTrackingPreview("51", 120, deps, now)) newGpsRequests++;
  }
  assert.equal(newGpsRequests, 0, "240 previews with fresh tracker evidence require no new GPS acquisition");
  point.capturedAt = new Date(now - 21000).toISOString();
  assert.equal(await readTrackingPreview("51", 120, deps, now), null);
  point.capturedAt = new Date(now).toISOString();
  for (const patch of [{ mocked: true }, { accuracy: 500 }, { sessionId: "other" }, { routeEligible: false, rejectionReason: "impossible_jump" }]) {
    const modified = { ...point, ...patch };
    assert.equal(await readTrackingPreview("51", 120, { ...deps, latest: async () => modified }, now), null);
  }
  assert.equal(await readTrackingPreview("52", 120, deps, now), null);
  point.routeEligible = false; point.rejectionReason = "stationary_noise";
  assert.ok(await readTrackingPreview("51", 120, deps, now));
});
