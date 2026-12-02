import assert from "node:assert/strict";
import test from "node:test";
import { reconcileWorkspaceRoster } from "../server/services/workspace-roster";
const companies = [{ id: "old", name: "Old" }, { id: "new", name: "New" }];
test("saved access includes direct accounts and replaces stale snapshot assignments in saved order", () => {
  const rows = reconcileWorkspaceRoster([{ id: "access_7", email: "worker@example.com", companyId: "old" }],
    [{ id: "51", email: "worker@example.com", name: "Worker" }, { id: "52", email: "direct@example.com" }],
    new Map([["51", ["new", "old"]], ["52", ["new"]]]), companies);
  assert.deepEqual(rows.map((row) => [row.id, row.companyId]), [["51", "new"], ["51", "old"], ["52", "new"]]);
  assert.equal(rows[0].companyName, "New");
  const reassigned = reconcileWorkspaceRoster([{ id: "51", companyId: "old" }], [{ id: "51" }],
    new Map([["51", ["new"]]]), companies);
  assert.deepEqual(reassigned.map((row) => row.companyId), ["new"]);
});
test("roster never maps email prefixes and excludes inactive, unassigned and deleted workspaces", () => {
  const rows = reconcileWorkspaceRoster([{ id: "access_7", email: "same@first.example", companyId: "old" }],
    [{ id: "51", email: "same@second.example" }, { id: "52", active: false }, { id: "53" }],
    new Map([["52", ["new"]], ["53", ["deleted"]]]), companies);
  assert.deepEqual(rows.map((row) => [row.id, row.companyId]), [["access_7", "old"]]);
  assert.deepEqual(reconcileWorkspaceRoster([{ id: "51", companyId: "old" }], [{ id: "51" }], new Map([["51", []]]), companies), []);
});

test("a conflicting legacy numeric ID cannot grant its old workspace to another account", () => {
  assert.deepEqual(reconcileWorkspaceRoster([{ id: "51", email: "old@example.com", companyId: "old" }],
    [{ id: "51", email: "different@example.com" }], new Map(), companies), []);
});
