import assert from "node:assert/strict";
import test from "node:test";
import { recoverAccountIdentity } from "../server/services/identity-recovery";
function database(duplicate = false) {
  const canonical = [{ rowid: 51, email: "worker@example.com" }, ...(duplicate ? [{ rowid: 52, email: "worker@example.com" }] : [])];
  const users = [{ id: "old-app", email: "worker@example.com" }];
  const requests = [{ id: "req", email: "worker@example.com" }];
  return { query: async (sql: string, params: string[]) => {
    if(sql.includes('lff_identity_resolutions')) return [[]];
    const rows = sql.includes("nmy5_user") ? canonical : sql.includes("lff_users") ? users : requests;
    return [rows.filter((row: any) => sql.includes("LOWER(TRIM(email))") ? row.email === params[0] : String(row.rowid || row.id) === params[0])];
  } } as any;
}
test("historical app, approved-request and numeric identities resolve to the same owner without rewriting history", async () => {
  for (const id of ["51", "dolibarr_51", "old-app", "access_req"]) {
    const recovered = await recoverAccountIdentity(database(), id);
    assert.equal(recovered.canonicalId, "51");
    assert.deepEqual(new Set(recovered.aliases), new Set(["51", "dolibarr_51", "old-app", "access_req"]));
  }
});
test("missing identity remains isolated; ambiguous email and database failure fail closed", async () => {
  assert.deepEqual(await recoverAccountIdentity(database(), "unknown"), { canonicalId: "unknown", aliases: ["unknown"] });
  await assert.rejects(recoverAccountIdentity(database(true), "old-app"), /Ambiguous/);
  await assert.rejects(recoverAccountIdentity({ query: async () => { throw Error("database unavailable"); } } as any, "51"), /unavailable/);
});

test("retired numeric IDs recover only with approved full-email evidence and reject an occupied alias", async () => {
  let occupied = false;
  const db = { query: async (sql: string) => {
    if(sql.includes('lff_identity_resolutions')) return [[]];
    if (sql.includes("nmy5_user") && sql.includes("rowid=?")) return [[]];
    if (sql.includes("nmy5_user") && sql.includes("LOWER")) return [[{ rowid: 51, email: "worker@example.com" }]];
    if (sql.includes("nmy5_user") && sql.includes("rowid IN")) return [occupied ? [{ rowid: 99 }] : []];
    if (sql.includes("lff_users")) return [[{ id: "99", email: "worker@example.com" }]];
    if (sql.includes("lff_access_requests")) return [[]];
    throw Error("Unexpected SQL");
  } } as any;
  const result = await recoverAccountIdentity(db, "99");
  assert.equal(result.canonicalId, "51");
  assert.deepEqual(new Set(result.aliases), new Set(["51", "dolibarr_51", "99", "dolibarr_99"]));
  occupied = true;
  await assert.rejects(recoverAccountIdentity(db, "99"), /conflicts/);
});

test("bulk and individual recovery agree, and duplicate request-only identities fail closed", async () => {
  const { indexIdentityEvidence } = await import("../server/services/identity-recovery");
  const resolve = indexIdentityEvidence({
    canonical: [{ rowid: 51, email: "worker@example.com" }],
    users: [{ id: "old-app", email: "worker@example.com" }],
    requests: [{ id: "req", email: "worker@example.com" }],
  });
  for (const id of ["51", "dolibarr_51", "old-app", "access_req", "unknown"]) {
    const single = await recoverAccountIdentity(database(), id);
    const bulk = resolve(id);
    assert.equal(bulk.canonicalId, single.canonicalId);
    assert.deepEqual(new Set(bulk.aliases), new Set(single.aliases));
  }
  const ambiguous = indexIdentityEvidence({ canonical: [], users: [], requests: [
    { id: "first", email: "same@example.com" }, { id: "second", email: "same@example.com" },
  ] });
  assert.throws(() => ambiguous("access_first"), /Ambiguous/);
});
