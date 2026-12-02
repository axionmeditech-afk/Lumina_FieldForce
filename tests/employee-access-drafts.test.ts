import assert from "node:assert/strict";
import { test } from "node:test";
import { retainEmployeeAccessDrafts, sameWorkspaceSelection } from "../lib/employee-access-drafts";

const roster = [
  { id: "51", email: "first@example.com", assignedCompanyIds: ["office_a"] },
  { id: "52", email: "second@example.com", assignedCompanyIds: ["office_b"] },
];

test("refresh and another employee save preserve unsaved workspace, role, and OFF drafts", () => {
  const refreshed = roster.map((employee) => ({ ...employee, role: "manager" as const, assignedCompanyIds: ["office_c"] }));
  assert.deepEqual(retainEmployeeAccessDrafts({ "52": ["office_b", "office_a"] }, roster, refreshed), { "52": ["office_b", "office_a"] });
  assert.deepEqual(retainEmployeeAccessDrafts({ "52": "hr" }, roster, refreshed), { "52": "hr" });
  assert.deepEqual(retainEmployeeAccessDrafts({ "52": false }, roster, refreshed), { "52": false });
  assert.deepEqual(retainEmployeeAccessDrafts({}, roster, refreshed), {}, "Untouched fields must hydrate from the server, not become stale drafts");
});

test("failed save refresh keeps empty workspace draft so retry cannot silently restore access", () => {
  assert.deepEqual(retainEmployeeAccessDrafts({ "51": [] }, roster, roster), { "51": [] });
});

test("approved-request ID transition retains drafts using full verified roster email", () => {
  const before = [{ id: "access_request-7", email: "Worker@Example.com" }];
  const after = [{ id: "app-user-7", email: "worker@example.com" }];
  assert.deepEqual(retainEmployeeAccessDrafts({ "access_request-7": false }, before, after), { "app-user-7": false });
});

test("removed, ambiguous, and different-domain identities never inherit drafts", () => {
  const before = [{ id: "old", email: "worker@example.com" }];
  assert.deepEqual(retainEmployeeAccessDrafts({ old: false }, before, []), {});
  assert.deepEqual(retainEmployeeAccessDrafts({ old: false }, before, [{ id: "other", email: "worker@another.com" }]), {});
  assert.deepEqual(retainEmployeeAccessDrafts({ old: false }, before, [{ id: "one", email: "worker@example.com" }, { id: "two", email: "worker@example.com" }]), {});
});

test("fresh canonical draft wins over an older alias and workspace order does not create false dirty state", () => {
  assert.deepEqual(retainEmployeeAccessDrafts({ old: false, next: true }, [{ id: "old", email: "worker@example.com" }], [{ id: "next", email: "worker@example.com" }]), { next: true });
  assert.equal(sameWorkspaceSelection(["a", "b"], ["b", "a"]), true);
  assert.equal(sameWorkspaceSelection([], ["a"]), false);
  assert.equal(sameWorkspaceSelection(["a", "c"], ["a", "b"]), false);
});

test('reused IDs, numeric-owner changes and ambiguous predecessor accounts cannot inherit another account draft', () => {
  assert.deepEqual(retainEmployeeAccessDrafts({ '51':false },[{ id:'51',email:'old@example.test' }],[{ id:'51',email:'new@example.test' }]),{});
  assert.deepEqual(retainEmployeeAccessDrafts({ '51':false },[{ id:'51',email:'same@example.test' }],[{ id:'52',email:'same@example.test' }]),{});
  assert.deepEqual(retainEmployeeAccessDrafts({ old:false, other:true },[{ id:'old',email:'same@example.test' },{ id:'other',email:'same@example.test' }],[{ id:'51',email:'same@example.test' }]),{});
  assert.deepEqual(retainEmployeeAccessDrafts({ dolibarr_51:false },[{ id:'dolibarr_51',email:'same@example.test' }],[{ id:'51',email:'same@example.test' }]),{ '51':false });
});
