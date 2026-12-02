import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import { coalesceEmployeeRoster } from "../lib/employee-access-roster";
import { registerAutoCheckoutPolicyRoutes } from "../server/routes/auto-checkout-policy.routes";
import { registerUserRoutes } from "../server/routes/users.routes";
import { deleteUserWorkspaceAccess, getUserWorkspaceAccess, listUserWorkspaceAccess, saveUserWorkspaceAccess } from "../server/services/user-workspace-access";

test("multi-workspace roster rows become one employee with all selected chips", () => {
  const rows = coalesceEmployeeRoster([
    { id: "51", email: "employee@example.com", companyId: "office_a", companyName: "Office A", assignedCompanyIds: ["office_a"] },
    { id: "51", email: "employee@example.com", companyId: "office_b", companyName: "Office B", assignedCompanyIds: ["office_b"] },
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].assignedCompanyIds, ["office_a", "office_b"]);
});

test('same-email canonical accounts remain separate and cannot acquire each other workspace chips', () => {
  const rows = coalesceEmployeeRoster([
    { id:'51',email:'shared@example.test',companyId:'one' },
    { id:'52',email:'shared@example.test',companyId:'two' },
    { id:'dolibarr_51',email:'shared@example.test',companyId:'three' },
  ]);
  assert.equal(rows.length,2);
  assert.deepEqual(rows[0].assignedCompanyIds,['one','three']);
  assert.deepEqual(rows[1].assignedCompanyIds,['two']);
});

test("saved workspace access survives a fresh read and can be removed", async () => {
  const data = new Map<string, string>();
  const pool = {
    execute: async (sql: string, params: any[] = []) => {
      if (sql.includes("INSERT INTO lff_user_workspace_access")) data.set(String(params[0]), String(params[1]));
      if (sql.includes("DELETE FROM lff_user_workspace_access")) data.delete(String(params[0]));
      return [{ affectedRows: 1 }];
    },
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes("lff_identity_resolutions")) return [[]];
      if (sql.includes("WHERE user_id = ?")) return [data.has(String(params[0])) ? [{ company_ids_json: data.get(String(params[0])) }] : []];
      return [[...data].map(([user_id, company_ids_json]) => ({ user_id, company_ids_json }))];
    },
  } as any;
  await saveUserWorkspaceAccess(pool, "51", ["office_a", "office_b"], "admin");
  assert.deepEqual((await getUserWorkspaceAccess(pool, "51"))?.companyIds, ["office_a", "office_b"]);
  assert.deepEqual((await listUserWorkspaceAccess(pool)).get("51"), ["office_a", "office_b"]);
  await deleteUserWorkspaceAccess(pool, "51");
  assert.equal(await getUserWorkspaceAccess(pool, "51"), null);
});

test("admin can turn off auto-checkout for an active Dolibarr user absent from the legacy roster", async () => {
  const policies = new Map<string, boolean>();
  const pool = {
    execute: async (sql: string, params: any[] = []) => {
      if (sql.includes("INSERT INTO lff_auto_checkout_policy")) policies.set(String(params[0]), Number(params[1]) === 1);
      return [{ affectedRows: 1 }];
    },
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes("lff_identity_resolutions")) return [[]];
      if (sql.includes("FROM nmy5_user")) return [String(params[0]) === "51" ? [{ rowid: 51 }] : []];
      if (sql.includes("FROM lff_users") || sql.includes("FROM lff_access_requests")) return [[]];
      if (sql.includes("WHERE user_id=?")) return [policies.has(String(params[0])) ? [{ enabled: policies.get(String(params[0])) ? 1 : 0 }] : []];
      return [[...policies].map(([user_id, enabled]) => ({ user_id, enabled: enabled ? 1 : 0 }))];
    },
  };
  const app = express();
  app.use(express.json());
  registerAutoCheckoutPolicyRoutes(app, {
    requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: "admin", role: "admin" }; next(); },
    requireRoles: () => (_req: any, _res: any, next: any) => next(),
    getMySqlPool: async () => pool,
    listEmployeesFromMySql: async () => [],
  });
  const server = app.listen(0);
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no port");
    const url = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${url}/api/admin/auto-checkout-policies/51`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).enabled, false);
    assert.equal(policies.get("51"), false);
    const missing = await fetch(`${url}/api/admin/auto-checkout-policies/999`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }),
    });
    assert.equal(missing.status, 404);
  } finally {
    server.close();
  }
});

test("direct Dolibarr user stays unassigned until admin saves workspace, then roster returns the saved selection", async () => {
  const access = new Map<string, string>();
  const autoPolicies = new Map<string, boolean>();
  const trackingPolicies = new Map<string, boolean>();
  let failTrackingWrite = false;
  let transactionSnapshot: { access: Map<string, string>; auto: Map<string, boolean>; tracking: Map<string, boolean> } | null = null;
  const companies = [
    { id: "office_a", name: "Office A", primaryBranch: "Main" },
    { id: "office_b", name: "Office B", primaryBranch: "Main" },
  ];
  const person = { rowid: 51, id: 51, login: "worker", email: "worker@example.com", firstname: "Field", lastname: "Worker", admin: 0, employee: 1, statut: 1, job: "Employee" };
  const pool = {
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes("lff_identity_resolutions")) return [[]];
      if (sql.includes("FROM lff_user_workspace_access")) {
        if (sql.includes("WHERE user_id = ?")) return [access.has(String(params[0])) ? [{ company_ids_json: access.get(String(params[0])) }] : []];
        return [[...access].map(([user_id, company_ids_json]) => ({ user_id, company_ids_json }))];
      }
      if (sql.includes("FROM lff_auto_checkout_policy")) return [autoPolicies.has(String(params[0])) ? [{ enabled: autoPolicies.get(String(params[0])) ? 1 : 0 }] : []];
      if (sql.includes("FROM lff_tracking_policy")) return [trackingPolicies.has(String(params[0])) ? [{ enabled: trackingPolicies.get(String(params[0])) ? 1 : 0 }] : []];
      if (sql.includes("FROM `nmy5_user`") || sql.includes("FROM nmy5_user")) {
        if (sql.includes("WHERE rowid = ?") && String(params[0]) !== "51") return [[]];
        return [[person]];
      }
      if (sql.includes("FROM lff_users")) return [[]];
      if (sql.includes("FROM lff_geofences") || sql.includes("FROM lff_attendance")) return [[]];
      return [[]];
    },
    execute: async (sql: string, params: any[] = []) => {
      if ((sql.startsWith("SELECT enabled") && sql.includes("FROM lff_tracking_policy"))) return [trackingPolicies.has(String(params[0])) ? [{ enabled: trackingPolicies.get(String(params[0])) ? 1 : 0 }] : []];
      if (sql.includes("INSERT INTO lff_tracking_policy") && failTrackingWrite) throw new Error("Simulated tracking policy failure");
      if (sql.includes("INSERT INTO lff_user_workspace_access")) access.set(String(params[0]), String(params[1]));
      if (sql.includes("INSERT INTO lff_auto_checkout_policy")) autoPolicies.set(String(params[0]), Number(params[1]) === 1);
      if (sql.includes("INSERT INTO lff_tracking_policy")) trackingPolicies.set(String(params[0]), Number(params[1]) === 1);
      return [{ affectedRows: 1 }];
    },
    getConnection() { return this; },
    beginTransaction: async () => { transactionSnapshot = { access: new Map(access), auto: new Map(autoPolicies), tracking: new Map(trackingPolicies) }; },
    commit: async () => { transactionSnapshot = null; },
    rollback: async () => {
      if (!transactionSnapshot) return;
      access.clear(); autoPolicies.clear(); trackingPolicies.clear();
      for (const [key, value] of transactionSnapshot.access) access.set(key, value);
      for (const [key, value] of transactionSnapshot.auto) autoPolicies.set(key, value);
      for (const [key, value] of transactionSnapshot.tracking) trackingPolicies.set(key, value);
      transactionSnapshot = null;
    },
    release: () => undefined,
  };
  const app = express();
  app.use(express.json());
  registerUserRoutes(app, {
    getMySqlPool: async () => pool,
    requireAuth: (_req: any, _res: any, next: any) => next(),
    requireRoles: () => (_req: any, _res: any, next: any) => next(),
    getRequestUser: () => ({ id: "admin", role: "admin", email: "admin@example.com", name: "Admin", companyId: "office_a", companyIds: ["office_a"] }),
    normalizeWhitespace: (value: string) => String(value || "").trim(),
    normalizeCompanyIds: (value: unknown) => Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string" && Boolean(id)))] : [],
    resolveRequestCompanyId: async () => "office_a",
    listCompanyProfilesFromMySqlRaw: async () => companies,
    ensureAccessRequestAssignmentColumns: async () => undefined,
    listAccessRequestsFromMySql: async () => [],
    normalizeEmail: (value: string) => String(value || "").trim().toLowerCase(),
    normalizeLoginKey: (value: string) => String(value || "").trim().toLowerCase(),
    isLegacyDemoProfileName: () => false,
    isLegacyDemoIdentity: () => false,
    normalizeRole: (value: string) => value || "employee",
    isSalesRole: () => false,
    normalizeDepartmentForRole: () => "Employee",
    DEFAULT_COMPANY_ID: "legacy_default",
    getCompanyProfilesByIds: async (ids: string[]) => new Map(companies.filter((company) => ids.includes(company.id)).map((company) => [company.id, company])),
    isDolibarrSuperuserReviewer: async () => false,
    removeAuthUserByEmail: () => undefined,
    forceDolibarrAdminPrivilegesForUserIdentity: async () => undefined,
    randomUUID: () => "test-id",
    deactivateAuthSession: async () => undefined,
  });
  const server = app.listen(0);
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no port");
    const url = `http://127.0.0.1:${address.port}`;
    const before = await (await fetch(`${url}/api/users?allCompanies=1`)).json();
    assert.equal(before.items[0].companyName, "Unassigned");
    assert.deepEqual(before.items[0].assignedCompanyIds, []);
    const save = await fetch(`${url}/api/users/51/access`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: person.email, login: person.login, role: "employee", companyIds: ["office_b"], autoCheckoutEnabled: false, trackingEnabled: false }),
    });
    assert.equal(save.status, 200, JSON.stringify(await save.json()));
    assert.equal(autoPolicies.get("51"), false);
    assert.equal(trackingPolicies.get("51"), false);
    const staleId = await fetch(`${url}/api/users/999/access`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: person.email, login: person.login, role: "employee", companyIds: ["office_a"], autoCheckoutEnabled: true, trackingEnabled: true }),
    });
    assert.equal(staleId.status, 404);
    assert.equal(autoPolicies.has("999"), false);
    assert.equal(trackingPolicies.has("999"), false);
    const after = await (await fetch(`${url}/api/users?allCompanies=1`)).json();
    assert.deepEqual(after.items.map((item: any) => item.assignedCompanyIds), [["office_b"]]);
    assert.equal(after.items[0].companyName, "Office B");
    failTrackingWrite = true;
    const failed = await fetch(`${url}/api/users/51/access`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: person.email, login: person.login, role: "employee", companyIds: ["office_a"], autoCheckoutEnabled: true, trackingEnabled: true }),
    });
    assert.equal(failed.status, 500);
    assert.deepEqual(JSON.parse(access.get("51") || "[]"), ["office_b"]);
    assert.equal(autoPolicies.get("51"), false);
    assert.equal(trackingPolicies.get("51"), false);
  } finally {
    server.close();
  }
});

test("approved request without a Dolibarr row saves workspace and both switches together", async () => {
  const access = new Map<string, string>();
  const auto = new Map<string, number>();
  const tracking = new Map<string, number>();
  let appAccountId: string | null = null;
  const office = { id: "office_a", name: "Office A", primaryBranch: "Main" };
  const pool = {
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes("lff_identity_resolutions")) return [[]];
      if (sql.includes("FROM nmy5_user")) return [[]];
      if (sql.includes("FROM lff_users")) return [appAccountId ? [{ id: appAccountId, email: "worker@example.com", name: "Worker", role: "employee", company_id: "office_a", company_ids_json: '["office_a"]', approval_status: "approved" }] : []];
      if (sql.includes("FROM lff_access_requests")) return [String(params[0]) === "request-7" ? [{ id: "request-7", email: "worker@example.com" }] : []];
      if (sql.includes("FROM lff_user_workspace_access")) return [sql.includes("WHERE user_id = ?")
        ? access.has(String(params[0])) ? [{ company_ids_json: access.get(String(params[0])) }] : []
        : [...access].map(([user_id, company_ids_json]) => ({ user_id, company_ids_json }))];
      if (sql.includes("FROM lff_auto_checkout_policy")) return [auto.has(String(params[0])) ? [{ enabled: auto.get(String(params[0])) }] : []];
      return [[]];
    },
    execute: async (sql: string, params: any[] = []) => {
      if ((sql.startsWith("SELECT enabled") && sql.includes("FROM lff_tracking_policy"))) return [tracking.has(String(params[0])) ? [{ enabled: tracking.get(String(params[0])) }] : []];
      if (sql.includes("INSERT INTO lff_user_workspace_access")) access.set(String(params[0]), String(params[1]));
      if (sql.includes("INSERT INTO lff_auto_checkout_policy")) auto.set(String(params[0]), Number(params[1]));
      if (sql.includes("INSERT INTO lff_tracking_policy")) tracking.set(String(params[0]), Number(params[1]));
      return [{ affectedRows: 1 }];
    },
    getConnection() { return this; },
    beginTransaction: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    release: () => undefined,
  } as any;
  const app = express();
  app.use(express.json());
  registerUserRoutes(app, {
    getMySqlPool: async () => pool,
    requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: "admin", role: "admin" }; next(); },
    requireRoles: () => (_req: any, _res: any, next: any) => next(),
    getRequestUser: () => ({ id: "admin", role: "admin", email: "admin@example.com", name: "Admin", companyId: "office_a" }),
    normalizeWhitespace: (value: string) => String(value || "").trim(),
    normalizeCompanyIds: (value: unknown) => Array.isArray(value) ? value.filter(Boolean) : [],
    resolveRequestCompanyId: async () => "office_a",
    listCompanyProfilesFromMySqlRaw: async () => [office],
    ensureAccessRequestAssignmentColumns: async () => undefined,
    listAccessRequestsFromMySql: async () => [{ id: "request-7", email: "worker@example.com", name: "Worker", assignedCompanyIds: [], status: "approved", requestedRole: "employee" }],
    normalizeEmail: (value: string) => String(value || "").trim().toLowerCase(),
    normalizeLoginKey: (value: string) => String(value || "").trim().toLowerCase(),
    isLegacyDemoProfileName: () => false,
    isLegacyDemoIdentity: () => false,
    normalizeRole: (value: string) => value || "employee",
    isSalesRole: () => false,
    normalizeDepartmentForRole: () => "Employee",
    getCompanyProfilesByIds: async () => new Map([["office_a", office]]),
    DEFAULT_COMPANY_ID: "legacy_default",
    isDolibarrSuperuserReviewer: async () => false,
    removeAuthUserByEmail: () => undefined,
    forceDolibarrAdminPrivilegesForUserIdentity: async () => undefined,
    randomUUID: () => "test-id",
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  try {
    const unassigned = await (await fetch(`http://127.0.0.1:${address.port}/api/users?allCompanies=1`)).json() as any;
    assert.equal(unassigned.items.length, 1, "Approved request-only users must remain assignable before workspace selection");
    assert.equal(unassigned.items[0].id, "access_request-7");
    assert.equal(unassigned.items[0].companyName, "Unassigned");
    assert.deepEqual(unassigned.items[0].assignedCompanyIds, []);
    const scoped = await (await fetch(`http://127.0.0.1:${address.port}/api/users`)).json() as any;
    assert.deepEqual(scoped.items, [], "Unassigned users must not leak into a workspace roster");
    const saved = await fetch(`http://127.0.0.1:${address.port}/api/users/access_request-7/access`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "worker@example.com", role: "employee", companyIds: ["office_a"], autoCheckoutEnabled: false, trackingEnabled: false }),
    });
    const body = await saved.json() as any;
    assert.equal(saved.status, 200, JSON.stringify(body));
    assert.equal(body.user.id, "access_request-7");
    assert.equal(body.user.autoCheckoutEnabled, false);
    assert.equal(body.user.trackingEnabled, false);
    assert.deepEqual(JSON.parse(access.get("access_request-7") || "[]"), ["office_a"]);
    assert.equal(auto.get("access_request-7"), 0);
    assert.equal(tracking.get("access_request-7"), 0);
    const conflicting = await fetch(`http://127.0.0.1:${address.port}/api/users/access_request-7/access`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "other@example.com", role: "employee", companyIds: ["office_a"], autoCheckoutEnabled: true, trackingEnabled: true }),
    });
    assert.equal(conflicting.status, 409, "A request ID cannot authorize updates for a different email");
    assert.equal(auto.get("access_request-7"), 0);
    assert.equal(tracking.get("access_request-7"), 0);
    appAccountId = "app-user-7";
    const reSaved = await fetch(`http://127.0.0.1:${address.port}/api/users/access_request-7/access`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "worker@example.com", role: "employee", companyIds: ["office_a"], autoCheckoutEnabled: true, trackingEnabled: true }),
    });
    const reSavedBody = await reSaved.json() as any;
    assert.equal(reSaved.status, 200, JSON.stringify(reSavedBody));
    assert.equal(reSavedBody.user.id, "app-user-7");
    assert.equal(auto.get("app-user-7"), 1);
    assert.equal(tracking.get("app-user-7"), 1);
    const roster = await (await fetch(`http://127.0.0.1:${address.port}/api/users?allCompanies=1`)).json() as any;
    assert.equal(roster.items[0].id, "app-user-7");
    assert.deepEqual(roster.items[0].assignedCompanyIds, ["office_a"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("canonical identity resolution cannot bypass protection against changing own access", async () => {
  let writes = 0;
  const app = express();
  app.use(express.json());
  registerUserRoutes(app, {
    requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: "51", role: "admin" }; next(); },
    requireRoles: () => (_req: any, _res: any, next: any) => next(),
    getRequestUser: () => ({ id: "dolibarr_51", role: "admin" }),
    normalizeWhitespace: (value: string) => String(value || "").trim(),
    normalizeEmail: (value: string) => String(value || "").trim().toLowerCase(),
    normalizeLoginKey: (value: string) => String(value || "").trim().toLowerCase(),
    normalizeCompanyIds: (value: unknown) => Array.isArray(value) ? value : [],
    normalizeRole: (value: string) => value,
    isSalesRole: () => false,
    normalizeDepartmentForRole: () => "Employee",
    getCompanyProfilesByIds: async () => new Map([["office_a", { id: "office_a", name: "Office A" }]]),
    getMySqlPool: async () => ({
      query: async () => [[{ rowid: 51, email: "admin@example.com", login: "admin" }]],
      execute: async () => { writes += 1; throw new Error("No write should be reached"); },
    }),
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/users/old-app-uuid/access`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@example.com", role: "employee", companyIds: ["office_a"] }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /own role or company access/);
    assert.equal(writes, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
