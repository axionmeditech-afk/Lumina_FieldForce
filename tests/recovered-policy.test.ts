import assert from "node:assert/strict";
import test from "node:test";
import { chooseRecoveredPolicy } from "../server/services/recovered-policy";
import { isTrackingEnabled, listTrackingPolicies, saveTrackingPolicy } from "../server/services/tracking-policy";
import { isAutoCheckoutEnabled, listAutoCheckoutPolicies, saveAutoCheckoutPolicy } from "../server/services/auto-checkout-policy";

function harness() {
  const policies = new Map<string, any>([
    ["lff_tracking_policy:old-app", { enabled: 0, updated_at: "2026-11-30T10:00:00Z" }],
    ["lff_auto_checkout_policy:access_req", { enabled: 0, updated_at: "2026-11-30T10:00:00Z" }],
  ]);
  let fail = false;
  const run = async (sql: string, params: any[] = []) => {
    if (fail) throw Error("database unavailable");
    if(sql.includes('lff_identity_resolutions')) return [[]];
    if (sql.startsWith("CREATE")) return [{}];
    if (sql.startsWith("INSERT INTO")) {
      const table = /INSERT INTO (\w+)/.exec(sql)![1];
      policies.set(table + ":" + params[0], { enabled: params[1], updated_at: "2026-12-02T10:00:00Z" });
      return [{ affectedRows: 1 }];
    }
    if (sql.includes("nmy5_user")) {
      if (sql.includes("rowid IN")) return [[]];
      return [!params.length || params[0] === "51" || params[0] === "worker@example.com" ? [{ rowid: 51, email: "worker@example.com" }] : []];
    }
    if (sql.includes("lff_users")) return [!params.length || params[0] === "old-app" || params[0] === "worker@example.com" ? [{ id: "old-app", email: "worker@example.com" }] : []];
    if (sql.includes("lff_access_requests")) return [!params.length || params[0] === "req" || params[0] === "worker@example.com" ? [{ id: "req", email: "worker@example.com" }] : []];
    const table = sql.includes("lff_auto_checkout_policy") ? "lff_auto_checkout_policy" : "lff_tracking_policy";
    if (sql.includes("WHERE user_id=?")) return [policies.has(table + ":" + params[0]) ? [policies.get(table + ":" + params[0])] : []];
    return [[...policies].filter(([key]) => key.startsWith(table + ":")).map(([key, row]) => ({ user_id: key.slice(table.length + 1), ...row }))];
  };
  return { pool: { query: run, execute: run } as any, policies, fail: () => { fail = true; } };
}
test("historical OFF policies survive ID changes and admin lists agree with employee reads", async () => {
  const h = harness();
  for (const id of ["51", "dolibarr_51", "old-app", "access_req"]) {
    assert.equal(await isTrackingEnabled(h.pool, id), false);
    assert.equal(await isAutoCheckoutEnabled(h.pool, id), false);
  }
  assert.equal((await listTrackingPolicies(h.pool))["51"], false);
  assert.equal((await listAutoCheckoutPolicies(h.pool))["dolibarr_51"], false);
  assert.equal(h.policies.size, 2, "recovery reads must not rewrite old policy rows");
  await saveTrackingPolicy(h.pool, "old-app", true, "admin");
  await saveAutoCheckoutPolicy(h.pool, "access_req", true, "admin");
  assert.equal(h.policies.get("lff_tracking_policy:51").enabled, 1);
  assert.equal(h.policies.get("lff_tracking_policy:old-app").enabled, 0);
  assert.equal(await isTrackingEnabled(h.pool, "old-app"), true);
  assert.equal((await listAutoCheckoutPolicies(h.pool))["access_req"], true);
  h.fail();
  await assert.rejects(isAutoCheckoutEnabled(h.pool, "51"), /unavailable/);
});
test("latest historical decision wins only with sufficient timestamps; canonical decision always wins", () => {
  const identity = { canonicalId: "51", aliases: ["51", "old", "older"] };
  const rows = [
    { user_id: "old", enabled: 0, updated_at: "2026-12-01T00:00:00Z" },
    { user_id: "older", enabled: 1, updated_at: "2026-11-01T00:00:00Z" },
  ];
  assert.equal(chooseRecoveredPolicy(identity, rows), false);
  assert.equal(chooseRecoveredPolicy(identity, [...rows, { user_id: "51", enabled: 1, updated_at: "2020-01-01T00:00:00Z" }]), true);
  assert.throws(() => chooseRecoveredPolicy(identity, rows.map(({ user_id, enabled }) => ({ user_id, enabled }))), /conflict/);
  assert.equal(chooseRecoveredPolicy(identity, []), null);
});

test("roster policy recovery uses four batched identity queries for 500 accounts including reviewed decisions", async () => {
  const { projectRecoveredPolicies } = await import("../server/services/recovered-policy");
  const canonical = Array.from({ length: 500 }, (_, i) => ({ rowid: i + 1, email: "person" + i + "@example.test" }));
  const users = canonical.map((row) => ({ id: "old-" + row.rowid, email: row.email }));
  const policies = users.map((row) => ({ user_id: row.id, enabled: 0, updated_at: "2026-12-01T00:00:00Z" }));
  let queries = 0;
  const db = { query: async (sql: string) => { queries++; return [sql.includes("nmy5_user") ? canonical : sql.includes("lff_users") ? users : []]; } } as any;
  const result = await projectRecoveredPolicies(db, policies);
  assert.equal(queries, 4);
  assert.equal(result["500"], false);
  assert.equal(result["dolibarr_1"], false);
  assert.equal(Object.keys(result).length, 1500);
});
