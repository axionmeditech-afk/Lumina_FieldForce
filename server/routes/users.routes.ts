import { AccountActionError, prepareAccountAction, commitAccountAction } from '../services/account-administration';
import { IdentityRecoveryError } from '../services/identity-recovery';
import { attendanceConnection, withAttendanceLock, getAttendanceIdentity } from "../services/attendance-lock";
import { selectAccountIdentity } from "../services/account-identity";
import type { Express } from "express";
import { ensureUserWorkspaceAccessTable, listUserWorkspaceAccess, saveUserWorkspaceAccess } from "../services/user-workspace-access";
import { ensureAutoCheckoutPolicyTable, saveAutoCheckoutPolicy } from "../services/auto-checkout-policy";
import { ensureTrackingPolicyTable, saveTrackingPolicy } from "../services/tracking-policy";
type AccessRequestRecord = any;
function ignoreMissingOptionalTable(error: unknown): void {
  const databaseError = error as { code?: string; errno?: number } | null;
  if (databaseError?.code === "ER_NO_SUCH_TABLE" || databaseError?.errno === 1146) return;
  throw error;
}
export function registerUserRoutes(app: Express, deps: Record<string, any>) {
const {
    getMySqlPool,
    requireAuth,
    requireRoles,
    getRequestUser,
    normalizeWhitespace,
    normalizeCompanyIds,
    resolveRequestCompanyId,
    listCompanyProfilesFromMySqlRaw,
    ensureAccessRequestAssignmentColumns,
    listAccessRequestsFromMySql,
    normalizeEmail,
    normalizeLoginKey,
    isLegacyDemoProfileName,
    isLegacyDemoIdentity,
    normalizeRole,
    isSalesRole,
    normalizeDepartmentForRole,
    DEFAULT_COMPANY_ID,
    removeAuthUserByEmail,
    randomUUID,
    getCompanyProfilesByIds,
    isDolibarrSuperuserReviewer,
    forceDolibarrAdminPrivilegesForUserIdentity,
  } = deps;
  const parseAssignedEmployeeIds = (value: unknown): string[] => {
    try {
      const parsed = typeof value === "string" ? JSON.parse(value) : value;
      if (!Array.isArray(parsed)) return [];
      return Array.from(new Set(parsed.map((item) => normalizeWhitespace(String(item || ""))).filter(Boolean)));
    } catch {
      return [];
    }
  };

  const syncWorkspaceGeofenceAccess = async (
    conn: any,
    employeeIdentityIds: string[],
    nextCompanyIds: string[],
  ): Promise<number> => {
    const identityIds = Array.from(new Set(employeeIdentityIds.map((item) => normalizeWhitespace(item)).filter(Boolean)));
    const companyIds = new Set(nextCompanyIds.map((item) => normalizeWhitespace(item)).filter(Boolean));
    if (!identityIds.length) return 0;
    const primaryId = identityIds[0];
    const companyPlaceholders = companyIds.size ? Array.from(companyIds).map(() => "?").join(", ") : "''";
    const containsClauses = identityIds.map(() => "JSON_CONTAINS(assigned_employee_ids_json, JSON_QUOTE(?))").join(" OR ");
    const [rows] = await conn.query(
      `SELECT id, company_id, assigned_employee_ids_json
       FROM lff_geofences
       WHERE company_id IN (${companyPlaceholders})${containsClauses ? ` OR ${containsClauses}` : ""}`,
      [...Array.from(companyIds), ...identityIds],
    ).catch((error: unknown) => { ignoreMissingOptionalTable(error); return [[] as any[]]; });
    let updated = 0;
    for (const row of rows || []) {
      const zoneId = normalizeWhitespace(String(row.id || ""));
      if (!zoneId) continue;
      const zoneCompanyId = normalizeWhitespace(String(row.company_id || ""));
      const current = parseAssignedEmployeeIds(row.assigned_employee_ids_json);
      const shouldAssign = Boolean(zoneCompanyId && companyIds.has(zoneCompanyId));
      const withoutAliases = current.filter((id) => !identityIds.includes(normalizeWhitespace(id)));
      const next = shouldAssign ? Array.from(new Set([...withoutAliases, primaryId])) : withoutAliases;
      if (next.length === current.length && next.every((id, index) => id === current[index])) continue;
      await conn.execute(
        `UPDATE lff_geofences SET assigned_employee_ids_json = ?, updated_at = NOW() WHERE id = ?`,
        [JSON.stringify(next), zoneId],
      );
      updated += 1;
    }
    return updated;
  };

  const closeOpenAttendanceOutsideWorkspaceAccess = async (
    conn: any,
    userIdentityIds: string[],
    nextCompanyIds: string[],
    reviewerName: string,
  ): Promise<void> => {
    const identityIds = Array.from(new Set(userIdentityIds.map((item) => normalizeWhitespace(item || "")).filter(Boolean)));
    const allowedCompanyIds = new Set(nextCompanyIds.map((item) => normalizeWhitespace(item)).filter(Boolean));
    if (!identityIds.length || !allowedCompanyIds.size) return;
    const placeholders = identityIds.map(() => "?").join(", ");
    const [rows] = await conn.query(
      `SELECT a.*
       FROM lff_attendance a
       WHERE a.user_id IN (${placeholders})
         AND a.type = 'checkin'
         AND NOT EXISTS (
           SELECT 1
           FROM lff_attendance later
           WHERE later.user_id IN (${placeholders})
             AND (later.company_id = a.company_id OR later.company_id IS NULL)
             AND later.type = 'checkout'
             AND later.timestamp >= a.timestamp
         )
       ORDER BY a.timestamp DESC
       LIMIT 1`,
      [...identityIds, ...identityIds],
    );
    const active = rows?.[0];
    const activeCompanyId = normalizeWhitespace(String(active?.company_id || ""));
    const activeUserId = normalizeWhitespace(String(active?.user_id || identityIds[0]));
    if (!active || !activeCompanyId || allowedCompanyIds.has(activeCompanyId)) return;
    await conn.execute(
      `INSERT INTO lff_attendance (
        id, user_id, user_name, company_id, type, timestamp, timestamp_server,
        lat, lng, geofence_id, geofence_name, device_id, is_inside_geofence,
        source, notes, approval_status, action_source, event_status, requires_review, close_reason
      ) VALUES (?, ?, ?, ?, 'checkout', NOW(), NOW(), ?, ?, ?, ?, ?, 0, 'manual', ?, 'pending', 'workspace_change', 'auto_closed_needs_review', 1, 'Workspace access removed by administrator')`,
      [
        randomUUID(),
        activeUserId,
        normalizeWhitespace(String(active.user_name || "")) || activeUserId,
        activeCompanyId,
        active.lat ?? null,
        active.lng ?? null,
        active.geofence_id ?? null,
        active.geofence_name ?? null,
        active.device_id ?? null,
        `System checkout because workspace access changed by ${reviewerName}. Previous workspace ${activeCompanyId} is no longer assigned.`,
      ],
    );
  };
app.get("/api/users", requireAuth, async (req, res) => {
    try {
      const conn = await getMySqlPool();
      const requestUser = getRequestUser(req);
      const requestedCompanyId = normalizeWhitespace(
        typeof req.query.companyId === "string" ? req.query.companyId : ""
      );
      const wantsAllCompanies =
        req.query.allCompanies === "1" ||
        req.query.allCompanies === "true";
      const allowedCompanyIds = new Set(
        normalizeCompanyIds(requestUser?.companyIds || (requestUser?.companyId ? [requestUser.companyId] : []))
      );
      const canListAllCompanies = wantsAllCompanies && requestUser?.role === "admin";
      const canUseRequestedCompany =
        requestedCompanyId &&
        (requestUser?.role === "admin" || allowedCompanyIds.has(requestedCompanyId));
      const companyId =
        canListAllCompanies ? "" :
        (canUseRequestedCompany ? requestedCompanyId : "") ||
        (await resolveRequestCompanyId(req)) ||
        requestUser?.companyId ||
        DEFAULT_COMPANY_ID;
      const companies = await listCompanyProfilesFromMySqlRaw();
      const companyById = new Map<string, any>(
        companies.map((company: any) => [company.id, company]),
      );
      const workspaceAccessByUserId = await listUserWorkspaceAccess(conn);
      try {
        await ensureAccessRequestAssignmentColumns();
      } catch {
        // Continue with the current schema; the access request reader will handle missing data.
      }

      let userRows: any[] = [];
      try {
        [userRows] = await conn.query(
          `SELECT
            u.rowid as id,
            u.login,
            u.firstname,
            u.lastname,
            u.email,
            u.office_phone,
            u.user_mobile,
            u.admin,
            u.employee,
            u.job,
            u.statut,
            p.employee_category
           FROM \`nmy5_user\` u
           LEFT JOIN \`nmy5_hrm_employee_profile\` p ON p.fk_user = u.rowid
           WHERE u.statut = 1`
        );
      } catch {
        [userRows] = await conn.query(
          `SELECT
            rowid as id,
            login,
            firstname,
            lastname,
            email,
            office_phone,
            user_mobile,
            admin,
            employee,
            job,
            statut,
            NULL as employee_category
           FROM \`nmy5_user\`
          WHERE statut = 1`
        );
      }
      let appUserRows: any[] = [];
      try {
        [appUserRows] = await conn.query(
          `SELECT id, name, email, role, company_id, company_name, company_ids_json,
                  department, branch, phone, join_date, manager_id, manager_name, approval_status
           FROM lff_users
           WHERE approval_status = 'approved'`
        );
      } catch {
        // Older installations may not have lff_users yet. Approved access
        // requests below remain the compatibility path.
      }
      const appUserByEmail = new Map<string, any>();
      for (const appUser of appUserRows || []) {
        const emailKey = normalizeEmail(String(appUser.email || ""));
        if (emailKey) appUserByEmail.set(emailKey, appUser);
      }
      const approvedRequests = await listAccessRequestsFromMySql("approved");
      const requestByEmail = new Map<string, AccessRequestRecord>();
      for (const r of approvedRequests) {
        const emailKey = normalizeEmail(r.email || "");
        if (emailKey && !requestByEmail.has(emailKey)) {
          requestByEmail.set(emailKey, r);
        }
      }

      const mappedByScope = new Map<string, Record<string, unknown>>();
      const mappedAccessRequestIds = new Set<string>();
      const addRosterEntry = (
        request: AccessRequestRecord,
        options?: {
          appUser?: any;
          dolibarrUser?: any;
          assignedCompanyId?: string;
          firstName?: string;
          lastName?: string;
          displayName?: string;
          login?: string;
          phone?: string;
          statut?: unknown;
        },
      ) => {
        const dolibarrId = normalizeWhitespace(String(options?.dolibarrUser?.rowid || options?.dolibarrUser?.id || ""));
        const requestEmail = normalizeEmail(request.email || "");
        const appUser = options?.appUser || (requestEmail ? appUserByEmail.get(requestEmail) || null : null);
        const accessId = dolibarrId || normalizeWhitespace(String(appUser?.id || `access_${request.id}`));
        const assignedCompanyIds = normalizeCompanyIds(workspaceAccessByUserId.get(accessId) || request.assignedCompanyIds)
          .filter((id: string) => companyById.has(id));
        if (companyId && !assignedCompanyIds.includes(companyId)) return;

        const dolibarrUser = options?.dolibarrUser || null;
        const firstName = normalizeWhitespace(options?.firstName || String(dolibarrUser?.firstname || ""));
        const lastName = normalizeWhitespace(options?.lastName || String(dolibarrUser?.lastname || ""));
        const login =
          normalizeWhitespace(options?.login || String(dolibarrUser?.login || requestEmail.split("@")[0] || ""));
        const displayName =
          normalizeWhitespace(options?.displayName || request.name) ||
          normalizeWhitespace(`${firstName} ${lastName}`) ||
          login ||
          requestEmail ||
          "Employee";
        if (
          isLegacyDemoProfileName(displayName) ||
          isLegacyDemoIdentity(requestEmail) ||
          isLegacyDemoIdentity(login) ||
          isLegacyDemoIdentity(String(dolibarrUser?.login || ""))
        ) {
          return;
        }

        let role: string = appUser?.role
          ? normalizeRole(String(appUser.role))
          : request.approvedRole
            ? normalizeRole(String(request.approvedRole))
            : request.requestedRole
              ? normalizeRole(String(request.requestedRole))
              : Number(dolibarrUser?.admin || 0) === 1
                ? "admin"
                : "";
        if (!role && dolibarrUser?.employee_category === "on_field") {
          role = "salesperson";
        } else if (!role && dolibarrUser?.employee_category === "fixed_location") {
          role = "employee";
        } else if (!role && dolibarrUser?.job) {
          const jobStr = String(dolibarrUser.job).toLowerCase();
          if (jobStr.includes("on field") || jobStr.includes("sales")) {
            role = "salesperson";
          } else if (jobStr.includes("fixed") || jobStr.includes("office") || jobStr.includes("support") || jobStr.includes("hr")) {
            role = "employee";
          }
        }
        const finalRole = normalizeRole(role || "employee");
        const employeeCategory =
          finalRole === "admin" ? null : isSalesRole(finalRole) ? "on_field" : "fixed_location";
        const rowid = normalizeWhitespace(String(dolibarrUser?.rowid || dolibarrUser?.id || ""));
        // Authentication tokens use the Dolibarr rowid as `sub`. Prefer that
        // canonical identity whenever the roster row is backed by Dolibarr;
        // using a legacy lff_users UUID here makes assigned visits invisible
        // to the same employee after login.
        const id = normalizeWhitespace(String(rowid || appUser?.id || `access_${request.id}`));
        const phone = normalizeWhitespace(options?.phone || String(dolibarrUser?.user_mobile || dolibarrUser?.office_phone || ""));
        const statut = options?.statut ?? dolibarrUser?.statut ?? 1;
        // Approved request-only accounts still need to be selectable by an
        // administrator before their first workspace assignment.
        const targetCompanyIds = companyId ? [companyId] : assignedCompanyIds.length ? assignedCompanyIds : [""];
        for (const assignedCompanyId of targetCompanyIds) {
          const company = companyById.get(assignedCompanyId);
          const key = `${assignedCompanyId}:${requestEmail || String(id) || displayName.toLowerCase()}`;
          mappedByScope.set(key, {
            id: String(id),
            rowid: rowid || undefined,
            user_id: String(id),
            login,
            firstname: firstName || displayName.split(" ")[0] || "",
            lastname: lastName || displayName.split(" ").slice(1).join(" ") || "",
            name: displayName,
            email: requestEmail,
            phone,
            town: "",
            address: "",
            zip: "",
            statut,
            status: statut,
            companyId: assignedCompanyId,
            companyName: !assignedCompanyId ? "Unassigned" :
              company?.name ||
              (assignedCompanyId === requestUser?.companyId ? requestUser?.companyName : "") ||
              request.requestedCompanyName ||
              assignedCompanyId,
            assignedCompanyIds,
            admin: finalRole === "admin" ? 1 : 0,
            employee: finalRole === "admin" ? 0 : 1,
            employeeCategory,
            employee_category: employeeCategory,
            role: finalRole,
            department: normalizeDepartmentForRole(finalRole, request.requestedDepartment || dolibarrUser?.job),
            branch:
              normalizeWhitespace(request.requestedBranch || "") ||
              company?.primaryBranch ||
              requestUser?.branch ||
              "Main Branch",
            managerId: request.assignedManagerId || undefined,
            managerName: request.assignedManagerName || undefined,
            stockistId: request.assignedStockistId || undefined,
            stockistName: request.assignedStockistName || undefined,
          });
        }
        mappedAccessRequestIds.add(String(request.id));
      };

      for (const row of userRows || []) {
        const email = normalizeEmail(String(row.email || ""));
        const appUser = email ? appUserByEmail.get(email) || null : null;

        // Find matching access request to get company assignments
        const request = (email && requestByEmail.get(email)) || null;
        if (!request) continue;

        addRosterEntry(request, {
          appUser,
          dolibarrUser: row,
          firstName: normalizeWhitespace(String(row.firstname || "")),
          lastName: normalizeWhitespace(String(row.lastname || "")),
          login: normalizeWhitespace(String(row.login || "")),
          phone: normalizeWhitespace(String(row.user_mobile || row.office_phone || "")),
          statut: row.statut ?? 1,
        });
      }

      for (const request of approvedRequests) {
        if (mappedAccessRequestIds.has(String(request.id))) continue;
        addRosterEntry(request);
      }

      // An approved app user is already a valid workspace member even when
      // their account was provisioned by an administrator/import and has no
      // matching access-request row. Do not silently drop those employees
      // from visit assignment pickers.
      const dolibarrUserByEmail = new Map<string, any>();
      for (const dolibarrUser of userRows || []) {
        const emailKey = normalizeEmail(String(dolibarrUser.email || ""));
        if (emailKey) dolibarrUserByEmail.set(emailKey, dolibarrUser);
      }
      for (const appUser of appUserRows || []) {
        const id = normalizeWhitespace(String(appUser.id || ""));
        const email = normalizeEmail(String(appUser.email || ""));
        const dolibarrUser = email ? dolibarrUserByEmail.get(email) || null : null;
        const canonicalId = normalizeWhitespace(String(dolibarrUser?.id || dolibarrUser?.rowid || id));
        const name = normalizeWhitespace(String(appUser.name || "")) || email || id || "Employee";
        const role = normalizeRole(String(appUser.role || "employee"));
        if (!canonicalId || isLegacyDemoProfileName(name) || isLegacyDemoIdentity(email)) continue;

        const assignedCompanyIds = normalizeCompanyIds(workspaceAccessByUserId.get(canonicalId) || [
          ...parseAssignedEmployeeIds(appUser.company_ids_json),
          appUser.company_id,
        ]).filter((companyId: string) => companyById.has(companyId));
        if (!assignedCompanyIds.length) {
          if (!companyId && !dolibarrUser) mappedByScope.set(`unassigned:${canonicalId}`, {
            id: canonicalId, user_id: canonicalId, name, email,
            role, companyId: "", companyName: "Unassigned", assignedCompanyIds: [],
            login: email ? email.split("@")[0] : canonicalId, statut: 1,
          });
          continue;
        }
        if (companyId && !assignedCompanyIds.includes(companyId)) continue;
        const targetCompanyIds = companyId ? [companyId] : assignedCompanyIds;
        for (const assignedCompanyId of targetCompanyIds) {
          const key = `${assignedCompanyId}:${email || canonicalId || name.toLowerCase()}`;
          if (mappedByScope.has(key)) continue;
          const company = companyById.get(assignedCompanyId);
          const employeeCategory = role === "admin" ? null : isSalesRole(role) ? "on_field" : "fixed_location";
          mappedByScope.set(key, {
            id: canonicalId,
            rowid: normalizeWhitespace(String(dolibarrUser?.id || dolibarrUser?.rowid || "")) || (/^\d+$/.test(canonicalId) ? canonicalId : undefined),
            user_id: canonicalId,
            login: normalizeWhitespace(String(dolibarrUser?.login || "")) || (email ? email.split("@")[0] : canonicalId),
            firstname: name.split(" ")[0] || name,
            lastname: name.split(" ").slice(1).join(" "),
            name,
            email,
            phone: normalizeWhitespace(String(appUser.phone || "")),
            town: "",
            address: "",
            zip: "",
            statut: 1,
            status: 1,
            companyId: assignedCompanyId,
            companyName: company?.name || String(appUser.company_name || assignedCompanyId),
            assignedCompanyIds,
            admin: role === "admin" ? 1 : 0,
            employee: role === "admin" ? 0 : 1,
            employeeCategory,
            employee_category: employeeCategory,
            role,
            department: normalizeWhitespace(String(appUser.department || "")) || normalizeDepartmentForRole(role, ""),
            branch: normalizeWhitespace(String(appUser.branch || "")) || company?.primaryBranch || "Main Branch",
            managerId: normalizeWhitespace(String(appUser.manager_id || "")) || undefined,
            managerName: normalizeWhitespace(String(appUser.manager_name || "")) || undefined,
          });
        }
      }

      // Dolibarr users can authenticate directly without first creating an
      // lff_access_requests/lff_users row. They still belong to the default
      // workspace and must be assignable; otherwise the picker only shows the
      // small subset that happened to use the app signup workflow.
      for (const dolibarrUser of userRows || []) {
        const rowId = normalizeWhitespace(String(dolibarrUser.id || dolibarrUser.rowid || ""));
        const email = normalizeEmail(String(dolibarrUser.email || ""));
        const login = normalizeWhitespace(String(dolibarrUser.login || ""));
        const appUser = email ? appUserByEmail.get(email) || null : null;
        const name = normalizeWhitespace(`${dolibarrUser.firstname || ""} ${dolibarrUser.lastname || ""}`) || login || email || rowId || "Employee";
        if (!rowId || isLegacyDemoProfileName(name) || isLegacyDemoIdentity(email) || isLegacyDemoIdentity(login)) continue;

        const assignedCompanyIds = normalizeCompanyIds(workspaceAccessByUserId.get(rowId) || [
          ...parseAssignedEmployeeIds(appUser?.company_ids_json),
          appUser?.company_id || DEFAULT_COMPANY_ID,
        ]).filter((companyId: string) => companyById.has(companyId));
        // A legacy/default company id is not an assignment to one of the
        // actual workspaces. Do not display the current admin workspace as
        // this employee's office until an admin explicitly saves access.
        if (!assignedCompanyIds.length) {
          if (companyId || Array.from(mappedByScope.values()).some((entry) => String(entry.id) === rowId)) continue;
          mappedByScope.set(`unassigned:${rowId}`, {
            id: rowId, rowid: rowId, user_id: rowId, login,
            firstname: normalizeWhitespace(String(dolibarrUser.firstname || "")),
            lastname: normalizeWhitespace(String(dolibarrUser.lastname || "")),
            name, email, role: appUser?.role ? normalizeRole(String(appUser.role)) : Number(dolibarrUser.admin || 0) === 1 ? "admin" : "employee",
            admin: dolibarrUser.admin, employee: dolibarrUser.employee,
            companyId: "", companyName: "Unassigned", assignedCompanyIds: [],
            branch: "", statut: dolibarrUser.statut ?? 1,
          });
          continue;
        }
        if (companyId && !assignedCompanyIds.includes(companyId)) continue;
        const targetCompanyIds = companyId ? [companyId] : assignedCompanyIds;
        let role = appUser?.role ? normalizeRole(String(appUser.role)) : Number(dolibarrUser.admin || 0) === 1 ? "admin" : "employee";
        if (!appUser?.role && String(dolibarrUser.employee_category || "").toLowerCase() === "on_field") {
          role = "salesperson";
        } else if (!appUser?.role && dolibarrUser.job) {
          const job = String(dolibarrUser.job).toLowerCase();
          if (job.includes("on field") || job.includes("sales")) role = "salesperson";
          else if (job.includes("hr")) role = "hr";
          else if (job.includes("manager") || job.includes("supervisor")) role = "manager";
        }
        const employeeCategory = role === "admin" ? null : isSalesRole(role) ? "on_field" : "fixed_location";
        const id = normalizeWhitespace(String(rowId || appUser?.id));
        for (const assignedCompanyId of targetCompanyIds) {
          const key = `${assignedCompanyId}:${email || id || name.toLowerCase()}`;
          if (mappedByScope.has(key)) continue;
          const company = companyById.get(assignedCompanyId);
          mappedByScope.set(key, {
            id,
            rowid: rowId,
            user_id: id,
            login,
            firstname: normalizeWhitespace(String(dolibarrUser.firstname || "")) || name.split(" ")[0] || name,
            lastname: normalizeWhitespace(String(dolibarrUser.lastname || "")) || name.split(" ").slice(1).join(" "),
            name,
            email,
            phone: normalizeWhitespace(String(dolibarrUser.user_mobile || dolibarrUser.office_phone || "")),
            town: "",
            address: "",
            zip: "",
            statut: dolibarrUser.statut ?? 1,
            status: dolibarrUser.statut ?? 1,
            companyId: assignedCompanyId,
            companyName: company?.name || (assignedCompanyId === requestUser?.companyId ? requestUser?.companyName : "") || assignedCompanyId,
            assignedCompanyIds,
            admin: role === "admin" ? 1 : 0,
            employee: role === "admin" ? 0 : 1,
            employeeCategory,
            employee_category: employeeCategory,
            role,
            department: normalizeDepartmentForRole(role, String(dolibarrUser.job || "")),
            branch: company?.primaryBranch || requestUser?.branch || "Main Branch",
          });
        }
      }

      const [disabledRows] = await conn.query('SELECT user_id FROM lff_account_controls').catch((error: unknown) => { ignoreMissingOptionalTable(error); return [[]]; });
      const disabled = new Set(disabledRows.map((row: any) => String(row.user_id)));
      res.json({ items: Array.from(mappedByScope.values()).filter((row: any) => !disabled.has(String(row.id))) });
    } catch (error) {
      console.error("Failed to list app users", error);
      res.status(500).json({
        message: error instanceof Error ? error.message : "Unable to load employees.",
      });
    }
  });

  const accountActionHandler = (action: 'deactivate' | 'reset_session') => async (req: any, res: any) => {
    const targetId = String(req.params.id || '').trim();
    const actorId = String(req.auth?.sub || getRequestUser(req)?.id || '').trim();
    try {
      const pool = await getMySqlPool();
      await prepareAccountAction(pool, action);
      const result = await withAttendanceLock(targetId, async () => {
        const conn = attendanceConnection.getStore();
        if (!conn) throw new Error('Database-backed account administration is required.');
        return commitAccountAction(conn, { action, targetId, actorId,
          email: typeof req.body?.email === 'string' ? req.body.email : undefined,
          login: typeof req.body?.login === 'string' ? req.body.login : undefined,
          requestId: req.body?.requestId });
      }, { allowDeactivated: true });
      if (result.email) removeAuthUserByEmail(result.email);
      res.json({ ok: true, [action === 'deactivate' ? 'deleted' : 'reset']: result });
    } catch (error) {
      const status = error instanceof AccountActionError ? error.status : error instanceof IdentityRecoveryError ? 409 : 500;
      res.status(status).json({ message: status === 500 ? 'Unable to confirm account action. Retry the same action to verify its result.' : (error as Error).message });
    }
  };
  app.delete('/api/users/:id', requireAuth, requireRoles('admin'), accountActionHandler('deactivate'));
  app.post('/api/users/:id/reset-session', requireAuth, requireRoles('admin'), accountActionHandler('reset_session'));

app.patch("/api/users/:id/access", requireAuth, requireRoles("admin"), async (req, res) => {
    const targetId = normalizeWhitespace(String(req.params.id || ""));
    const body = (req.body || {}) as {
      email?: unknown;
      login?: unknown;
      name?: unknown;
      role?: unknown;
      companyIds?: unknown;
      autoCheckoutEnabled?: unknown;
      trackingEnabled?: unknown;
    };
    const targetEmail = normalizeEmail(typeof body.email === "string" ? body.email : "");
    const targetLogin = normalizeLoginKey(typeof body.login === "string" ? body.login : "");
    const targetName = normalizeWhitespace(typeof body.name === "string" ? body.name : "");
    let directDolibarrId = /^dolibarr_(\d+)$/i.exec(targetId)?.[1] || (/^\d+$/.test(targetId) ? targetId : "");
    const nextRole = normalizeRole(body.role);
    const nextCompanyIds = normalizeCompanyIds(body.companyIds);
    const hasAutoCheckoutSetting = Object.prototype.hasOwnProperty.call(body, "autoCheckoutEnabled");
    const hasTrackingSetting = Object.prototype.hasOwnProperty.call(body, "trackingEnabled");
    const requestUser = getRequestUser(req);
    const requestUserId = normalizeWhitespace(String(requestUser?.id || req.auth?.sub || "")).replace(/^dolibarr_/i, "");

    if (!targetId && !targetEmail && !targetLogin) {
      res.status(400).json({ message: "Employee id or email is required." });
      return;
    }
    if (!nextCompanyIds.length) {
      res.status(400).json({ message: "Select at least one company." });
      return;
    }
    if (typeof body.role !== "string" || !["employee", "salesperson", "manager", "hr", "admin"].includes(body.role)) {
      res.status(400).json({ message: "Select a valid access role." });
      return;
    }
    if (hasAutoCheckoutSetting !== hasTrackingSetting ||
      (hasAutoCheckoutSetting && (typeof body.autoCheckoutEnabled !== "boolean" || typeof body.trackingEnabled !== "boolean"))) {
      res.status(400).json({ message: "Provide both auto-checkout and tracking as ON/OFF settings." });
      return;
    }
    if (
      targetId && requestUserId && (targetId === requestUserId || directDolibarrId === requestUserId)
    ) {
      res.status(400).json({ message: "You cannot change your own role or company access." });
      return;
    }
    if (nextRole === "admin") {
      const canPromoteAdmin = await isDolibarrSuperuserReviewer(req);
      if (!canPromoteAdmin) {
        res.status(403).json({
          message: "Only the primary admin can grant admin access.",
        });
        return;
      }
    }

    try {
      const selectedCompaniesById = await getCompanyProfilesByIds(nextCompanyIds);
      const validCompanyIds = nextCompanyIds.filter((companyId: string) => selectedCompaniesById.has(companyId));
      const missingCompanyIds = nextCompanyIds.filter((companyId: string) => !selectedCompaniesById.has(companyId));
      if (validCompanyIds.length === 0) {
        res.status(400).json({ message: "One or more selected companies are invalid." });
        return;
      }
      if (missingCompanyIds.length > 0) {
        res.status(400).json({ message: "A selected workspace no longer exists. Refresh the list before saving." });
        return;
      }

      const primaryCompany = selectedCompaniesById.get(validCompanyIds[0]);
      if (!primaryCompany) {
        res.status(400).json({ message: "Primary company is invalid." });
        return;
      }

      const conn = await getMySqlPool();
      if (!directDolibarrId && targetId) {
        try {
          const recovered = await (deps.getAttendanceIdentity || getAttendanceIdentity)(targetId);
          if (/^\d+$/.test(recovered.canonicalId) && recovered.aliases.includes(targetId)) directDolibarrId = recovered.canonicalId;
        } catch (error) { res.status(409).json({message:error instanceof Error ? error.message : 'Identity review is required.'}); return; }
      }
      const [rows] = directDolibarrId
        ? await conn.query(
          `SELECT rowid, login, email, firstname, lastname, admin FROM nmy5_user WHERE rowid = ? LIMIT 1`,
          [directDolibarrId],
        )
        : await conn.query(
          `SELECT rowid, login, email, firstname, lastname, admin
           FROM nmy5_user WHERE LOWER(TRIM(email)) = ? OR LOWER(TRIM(login)) = ? LIMIT 3`,
          [targetEmail || "__none__", targetLogin || "__none__"],
        );
      let dolibarrUser: any;
      try { dolibarrUser = selectAccountIdentity(rows || [], { email: targetEmail, login: targetLogin, directId: directDolibarrId || undefined }); }
      catch (error) { res.status(409).json({ message: error instanceof Error ? error.message : "Account identity is ambiguous." }); return; }
      if (directDolibarrId && !dolibarrUser) {
        res.status(404).json({ message: "This employee account no longer exists. Refresh Account & Access." });
        return;
      }
      let approvedAppId = "";
      let approvedRequestId = "";
      let approvedEmail = "";
      if (!dolibarrUser) {
        const requestId = targetId.startsWith("access_") ? targetId.slice(7) : targetId;
        const [appRows] = await conn.query(
          "SELECT id, email FROM lff_users WHERE (id = ? OR LOWER(TRIM(email)) = ?) AND approval_status = 'approved' LIMIT 3",
          [targetId || "__none__", targetEmail || "__none__"],
        );
        const [requestRows] = await conn.query(
          "SELECT id, email FROM lff_access_requests WHERE (id = ? OR LOWER(TRIM(email)) = ?) AND status = 'approved' LIMIT 3",
          [requestId || "__none__", targetEmail || "__none__"],
        );
        try {
          const selectApproved = (candidates: any[], id: string) => {
            const identities = candidates.map((row) => ({ ...row, rowid: String(row.id) }));
            return selectAccountIdentity(identities, {
              email: targetEmail,
              directId: identities.some((row) => row.rowid === id) ? id : undefined,
            });
          };
          const appUser = selectApproved(appRows || [], targetId);
          const request = selectApproved(requestRows || [], requestId);
          approvedAppId = normalizeWhitespace(String(appUser?.id || ""));
          approvedRequestId = normalizeWhitespace(String(request?.id || ""));
          approvedEmail = normalizeEmail(String(appUser?.email || request?.email || ""));
          if (appUser && request && normalizeEmail(appUser.email) !== normalizeEmail(request.email)) {
            throw new Error("Account and approval request identities conflict. Refresh Account & Access.");
          }
        } catch (error) {
          res.status(409).json({ message: error instanceof Error ? error.message : "Account identity is ambiguous." });
          return;
        }
        if (!approvedAppId && !approvedRequestId) {
          res.status(404).json({ message: "Employee no longer exists. Refresh the list and retry." });
          return;
        }
      }
      const resolvedUserId = normalizeWhitespace(String(dolibarrUser?.rowid || approvedAppId || (approvedRequestId ? `access_${approvedRequestId}` : targetId) || ""));
      const resolvedEmail = normalizeEmail(String(dolibarrUser?.email || approvedEmail || targetEmail || ""));
      const resolvedLogin = normalizeLoginKey(String(dolibarrUser?.login || targetLogin || ""));
      const resolvedName =
        targetName ||
        normalizeWhitespace(`${dolibarrUser?.firstname || ""} ${dolibarrUser?.lastname || ""}`) ||
        resolvedEmail ||
        resolvedLogin ||
        resolvedUserId;
      if (!resolvedUserId && !resolvedEmail && !resolvedLogin) {
        res.status(404).json({ message: "Employee not found." });
        return;
      }

      // A stale app/request id may resolve to the current administrator's
      // canonical account. Recheck after resolution, before any writes.
      if (
        (resolvedUserId && requestUserId && resolvedUserId.replace(/^dolibarr_/i, "") === requestUserId) ||
        (!/^\d+$/.test(requestUserId) && resolvedEmail && requestUser?.email && resolvedEmail === normalizeEmail(requestUser.email)) ||
        (!/^\d+$/.test(requestUserId) && resolvedLogin && requestUser?.login && resolvedLogin === normalizeLoginKey(requestUser.login))
      ) {
        res.status(400).json({ message: "You cannot change your own role or company access." });
        return;
      }

      const isAdminRole = nextRole === "admin";
      const isSalespersonRole = isSalesRole(nextRole);
      const employeeCategory = isAdminRole ? null : isSalespersonRole ? "on_field" : "fixed_location";
      const department = normalizeDepartmentForRole(nextRole, String(dolibarrUser?.job || ""));
      const jobLabel =
        nextRole === "admin"
          ? "Admin"
          : nextRole === "hr"
            ? "HR"
            : nextRole === "manager"
              ? "Manager"
              : isSalespersonRole
                ? "On Field Sales"
                : "Fixed Location Employee";

      // Table creation must happen before BEGIN: MySQL DDL commits an open
      // transaction. Role, workspace and both switches then share one commit.
      await ensureUserWorkspaceAccessTable(conn);
      if (hasAutoCheckoutSetting) {
        await Promise.all([ensureAutoCheckoutPolicyTable(conn), ensureTrackingPolicyTable(conn)]);
      }
      await deps.prepareAttendance?.();
      await (deps.withAttendanceLock || withAttendanceLock)(resolvedUserId, async () => {
      const lockedIdentity = await (deps.getAttendanceIdentity || getAttendanceIdentity)(resolvedUserId);
      if (lockedIdentity.canonicalId !== resolvedUserId) {
        throw new Error("Employee identity changed while saving. Reload Account & Access and retry.");
      }
      const attendanceAliases = lockedIdentity.aliases;
      if (attendanceAliases.includes(requestUserId)) throw new Error("You cannot change your own role or company access.");
      const aliasPlaceholders = attendanceAliases.map(() => '?').join(',');
      const requestAliases = attendanceAliases.filter((id: string) => id.startsWith('access_')).map((id: string) => id.slice(7));
      const borrowedConnection = attendanceConnection.getStore();
      const transaction = borrowedConnection || await conn.getConnection();
      try {
        await transaction.beginTransaction();
        const [lockedRows] = dolibarrUser
          ? await transaction.query("SELECT rowid FROM nmy5_user WHERE rowid = ? AND statut = 1 FOR UPDATE", [resolvedUserId])
          : approvedAppId
            ? await transaction.query("SELECT id FROM lff_users WHERE id = ? AND approval_status = 'approved' FOR UPDATE", [approvedAppId])
            : await transaction.query("SELECT id FROM lff_access_requests WHERE id = ? AND status = 'approved' FOR UPDATE", [approvedRequestId]);
        if (!lockedRows.length) throw new Error("Employee changed while saving. Refresh Account & Access and retry.");

      if (dolibarrUser) {
        await transaction.execute(
          `UPDATE nmy5_user
           SET admin = ?, employee = ?, job = ?, statut = 1, tms = NOW()
           WHERE rowid = ?`,
          [
            isAdminRole ? 1 : 0,
            isAdminRole ? 0 : 1,
            jobLabel,
            resolvedUserId,
          ]
        );
      }

      if (dolibarrUser && /^\d+$/.test(resolvedUserId) && !isAdminRole) {
        try {
          const [profileUpdate] = await transaction.execute(
            `UPDATE nmy5_hrm_employee_profile SET employee_category = ? WHERE fk_user = ?`,
            [employeeCategory, resolvedUserId]
          );
          const affected = Number((profileUpdate as { affectedRows?: number })?.affectedRows || 0);
          if (affected === 0) {
            await transaction.execute(
              `INSERT INTO nmy5_hrm_employee_profile (fk_user, employee_category) VALUES (?, ?)`,
              [resolvedUserId, employeeCategory]
            );
          }
        } catch (error) {
          // Older installations may not have the HRM profile table.
          ignoreMissingOptionalTable(error);
        }
      }

      if (requestAliases.length) {
        await transaction.execute(
          `UPDATE lff_access_requests
           SET status = 'approved',
               approved_role = ?,
               assigned_company_ids_json = ?,
               reviewed_at = NOW(),
               reviewed_by_id = ?,
               reviewed_by_name = ?,
               review_comment = TRIM(CONCAT(COALESCE(review_comment, ''), '\nAccess updated by admin on ', NOW()))
           WHERE id IN (${requestAliases.map(() => '?').join(',')})`,
          [
            nextRole,
            JSON.stringify(validCompanyIds),
            normalizeWhitespace(requestUser?.id || req.auth?.sub || "admin"),
            normalizeWhitespace(requestUser?.name || req.auth?.email || "Admin"),
            ...requestAliases,
          ]
        ).catch(ignoreMissingOptionalTable);
      }

      const companyIdsJson = JSON.stringify(validCompanyIds);
      const updateValues = [
        nextRole,
        primaryCompany.id,
        primaryCompany.name,
        companyIdsJson,
        department,
        primaryCompany.primaryBranch || requestUser?.branch || "Main Branch",
      ];
      await transaction.execute(
        `UPDATE lff_users
         SET role = ?, company_id = ?, company_name = ?, company_ids_json = ?,
             department = ?, branch = ?, approval_status = 'approved', updated_at = NOW()
         WHERE id IN (${aliasPlaceholders})`,
        [...updateValues, ...attendanceAliases]
      ).catch(ignoreMissingOptionalTable);
      await transaction.execute(
        `UPDATE lff_employees
         SET role = ?, company_id = ?, department = ?, branch = ?
         WHERE id IN (${aliasPlaceholders})`,
        [
          nextRole,
          primaryCompany.id,
          department,
          primaryCompany.primaryBranch || requestUser?.branch || "Main Branch",
          ...attendanceAliases,
        ]
      ).catch(ignoreMissingOptionalTable);

      const geofenceIdentityIds = [resolvedUserId, ...attendanceAliases.filter((id: string) => id !== resolvedUserId)];
      await syncWorkspaceGeofenceAccess(transaction, geofenceIdentityIds, validCompanyIds);
      await saveUserWorkspaceAccess(
        transaction as any,
        resolvedUserId || targetId,
        validCompanyIds,
        normalizeWhitespace(requestUser?.id || req.auth?.sub || "admin"),
      );

      await closeOpenAttendanceOutsideWorkspaceAccess(
        transaction,
        attendanceAliases,
        validCompanyIds,
        normalizeWhitespace(requestUser?.name || req.auth?.email || "Admin"),
      );

      if (hasAutoCheckoutSetting) {
        const policyUserId = resolvedUserId || targetId;
        const actorId = normalizeWhitespace(requestUser?.id || req.auth?.sub || "admin");
        await saveAutoCheckoutPolicy(transaction as any, policyUserId, body.autoCheckoutEnabled as boolean, actorId);
        await saveTrackingPolicy(transaction as any, policyUserId, body.trackingEnabled as boolean, actorId);
      }
        await transaction.commit();
      } catch (error) {
        await transaction.rollback();
        throw error;
      } finally {
        if (!borrowedConnection) transaction.release();
      }

      });

      if (resolvedEmail) removeAuthUserByEmail(resolvedEmail);
      let warning: string | undefined;
      if (isAdminRole) {
        await forceDolibarrAdminPrivilegesForUserIdentity({
          id: resolvedUserId,
          name: resolvedName,
          email: resolvedEmail,
          login: resolvedLogin || undefined,
          role: "admin",
          companyId: primaryCompany.id,
          companyName: primaryCompany.name,
          companyIds: validCompanyIds,
          department,
          branch: primaryCompany.primaryBranch || requestUser?.branch || "Main Branch",
          phone: "",
          joinDate: new Date().toISOString().slice(0, 10),
        }).catch((error: unknown) => {
          console.error("Additional Dolibarr admin privilege sync failed after access commit", error);
          warning = "Access was saved, but additional Dolibarr admin privileges could not be synchronized. Contact the server administrator.";
        });
      }

      res.json({
        ok: true,
        ...(warning ? { warning } : {}),
        user: {
          id: resolvedUserId || targetId,
          email: resolvedEmail,
          name: resolvedName,
          role: nextRole,
          companyId: primaryCompany.id,
          companyName: primaryCompany.name,
          companyIds: validCompanyIds,
          ...(hasAutoCheckoutSetting ? {
            autoCheckoutEnabled: body.autoCheckoutEnabled,
            trackingEnabled: body.trackingEnabled,
          } : {}),
        },
      });
    } catch (error) {
      res.status(500).json({
        message: error instanceof Error ? error.message : "Unable to update employee access.",
      });
    }
  });
}
