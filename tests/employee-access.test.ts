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

test("saved workspace access survives a fresh read and can be removed", async () => {
  const data = new Map<string, string>();
  const pool = {
    execute: async (sql: string, params: any[] = []) => {
      if (sql.includes("INSERT INTO lff_user_workspace_access")) data.set(String(params[0]), String(params[1]));
      if (sql.includes("DELETE FROM lff_user_workspace_access")) data.delete(String(params[0]));
      return [{ affectedRows: 1 }];
    },
    query: async (sql: string, params: any[] = []) => {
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
  const companies = [
    { id: "office_a", name: "Office A", primaryBranch: "Main" },
    { id: "office_b", name: "Office B", primaryBranch: "Main" },
  ];
  const person = { rowid: 51, id: 51, login: "worker", email: "worker@example.com", firstname: "Field", lastname: "Worker", admin: 0, employee: 1, statut: 1, job: "Employee" };
  const pool = {
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes("FROM lff_user_workspace_access")) {
        if (sql.includes("WHERE user_id = ?")) return [access.has(String(params[0])) ? [{ company_ids_json: access.get(String(params[0])) }] : []];
        return [[...access].map(([user_id, company_ids_json]) => ({ user_id, company_ids_json }))];
      }
      if (sql.includes("FROM `nmy5_user`") || sql.includes("FROM nmy5_user")) return [[person]];
      if (sql.includes("FROM lff_users")) return [[]];
      if (sql.includes("FROM lff_geofences") || sql.includes("FROM lff_attendance")) return [[]];
      return [[]];
    },
    execute: async (sql: string, params: any[] = []) => {
      if (sql.includes("INSERT INTO lff_user_workspace_access")) access.set(String(params[0]), String(params[1]));
      return [{ affectedRows: 1 }];
    },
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
      body: JSON.stringify({ email: person.email, login: person.login, role: "employee", companyIds: ["office_b"] }),
    });
    assert.equal(save.status, 200, JSON.stringify(await save.json()));
    const after = await (await fetch(`${url}/api/users?allCompanies=1`)).json();
    assert.deepEqual(after.items.map((item: any) => item.assignedCompanyIds), [["office_b"]]);
    assert.equal(after.items[0].companyName, "Office B");
  } finally {
    server.close();
  }
});
