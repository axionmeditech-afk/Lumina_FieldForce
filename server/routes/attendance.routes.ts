import { toMumbaiDateKey } from "@/lib/ist-time";
import type { Express, RequestHandler } from "express";
import type { AttendanceRecord } from "@/lib/types";

export type AttendanceRouteDeps = {
  requireAuth: RequestHandler;
  firstString: (value: unknown) => string;
  ensureUserMatch: (req: any, userId: string) => boolean;
  isMySqlStateEnabled: () => boolean;
  storage: {
    getAttendanceToday: (userId: string) => Promise<AttendanceRecord[]>;
    findActiveAttendance: (userId: string) => Promise<AttendanceRecord | null>;
    getCompanyAttendanceForDate: (companyId: string, date: string) => Promise<AttendanceRecord[]>;
    getAttendanceHistory: (userId: string) => Promise<AttendanceRecord[]>;
  };
  findActiveAttendanceInMySql: (userId: string) => Promise<AttendanceRecord | null>;
  listAttendanceTodayFromMySql: (userId: string) => Promise<AttendanceRecord[]>;
  listAttendanceTodayFromMySqlAll: (companyId: string, dateKey?: string, endDateKey?: string) => Promise<AttendanceRecord[]>;
  listAttendanceHistoryFromMySql: (userId: string, limit?: number) => Promise<AttendanceRecord[]>;
  listAttendanceForUserDateFromMySql: (userId: string, dateKey: string) => Promise<AttendanceRecord[]>;
  getRequestUser: (req: any) => any;
  normalizeWhitespace: (value: string) => string;
  normalizeCompanyIds: (value: unknown) => string[];
  resolveRequestCompanyId: (req: any) => Promise<string | null>;
  defaultCompanyId: string;
  getMySqlPool: () => Promise<any>;
  getAttendanceByIdFromMySql: (id: string) => Promise<AttendanceRecord | null>;
  syncApprovedAttendance: (record: AttendanceRecord) => Promise<void>;
  broadcastAttendanceUpdate: (record: AttendanceRecord) => void;
};

export function registerAttendanceRoutes(app: Express, deps: AttendanceRouteDeps) {
  app.patch("/api/attendance/:id/approval", deps.requireAuth, async (req: any, res) => {
    try {
      if (!["admin", "hr", "manager"].includes(req.auth?.role || "")) { res.status(403).json({ message: "Attendance review access is required." }); return; }
      const status = req.body?.status === "approved" || req.body?.status === "rejected" ? req.body.status : null;
      if (!status) { res.status(400).json({ message: "Choose approved or rejected." }); return; }
      const existing = await deps.getAttendanceByIdFromMySql(String(req.params.id || ""));
      if (!existing) { res.status(404).json({ message: "Attendance record not found." }); return; }
      if (existing.actionSource === "shift_cutoff" && !["admin", "hr"].includes(req.auth?.role || "")) {
        res.status(403).json({ message: "HR approval is required for an auto-closed checkout." }); return;
      }
      const reviewer = deps.getRequestUser(req);
      const permittedCompanies = new Set(deps.normalizeCompanyIds(reviewer?.companyIds || (reviewer?.companyId ? [reviewer.companyId] : [])));
      if (req.auth?.role !== "admin" && (!existing.companyId || !permittedCompanies.has(existing.companyId))) {
        res.status(403).json({ message: "Workspace access denied." }); return;
      }
      if (existing.approvalStatus !== "pending") { res.status(409).json({ message: "Attendance has already been reviewed." }); return; }
      const reviewerName = String(reviewer?.name || req.auth?.email || "Reviewer").slice(0, 191);
      const comment = String(req.body?.comment || "").slice(0, 2000) || null;
      const pool = await deps.getMySqlPool();
      const [result] = await pool.execute(
        `UPDATE lff_attendance SET approval_status=?, approval_reviewed_by_id=?, approval_reviewed_by_name=?, approval_reviewed_at=NOW(), approval_comment=?, requires_review=CASE WHEN ?='approved' THEN 0 ELSE requires_review END WHERE id=? AND approval_status='pending'`,
        [status, String(req.auth?.sub || ""), reviewerName, comment, status, existing.id],
      );
      if (!Number((result as any).affectedRows || 0)) { res.status(409).json({ message: "Attendance has already been reviewed." }); return; }
      const updated = await deps.getAttendanceByIdFromMySql(existing.id);
      if (!updated) { res.status(503).json({ message: "Attendance review was saved but cannot be reloaded." }); return; }
      res.json(updated);
      try { deps.broadcastAttendanceUpdate(updated); } catch { /* review is saved */ }
      if (status === "approved" && updated.actionSource === "shift_cutoff") {
        void deps.syncApprovedAttendance(updated).catch((error) => console.warn("[attendance] approved auto-close sync failed", error));
      }
    } catch (error) {
      console.error("[attendance] review failed", error);
      if (!res.headersSent) res.status(503).json({ message: "Unable to review attendance right now." });
    }
  });

  app.get("/api/attendance/status", deps.requireAuth, async (req, res) => {
    const userId = req.auth!.sub;
    const date = typeof req.query.date === "string" ? req.query.date : toMumbaiDateKey(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ message: "Invalid date" }); return; }
    try {
      const [records, active] = deps.isMySqlStateEnabled()
        ? await Promise.all([deps.listAttendanceForUserDateFromMySql(userId, date), deps.findActiveAttendanceInMySql(userId)])
        : await Promise.all([deps.storage.getAttendanceHistory(userId).then(rows => rows.filter(row => toMumbaiDateKey(row.timestamp) === date)), deps.storage.findActiveAttendance(userId)]);
      const requestUser = deps.getRequestUser(req);
      const activeCompanyId =
        (await deps.resolveRequestCompanyId(req)) ||
        requestUser?.companyId ||
        null;
      const scopedRecords = activeCompanyId
        ? records.filter((record) => !record.companyId || record.companyId === activeCompanyId)
        : records;
      // An employee's open attendance must remain visible even when the app's
      // currently selected workspace changed after check-in. Hiding it here
      // produces a split-brain UI (dashboard OUT, attendance Checkout) and
      // prevents the employee from closing the old session. Company scoping
      // still applies to the daily timeline; the authenticated user's active
      // record is safe to return and is required to reconcile attendance.
      res.set("Cache-Control", "no-store").json({ records: scopedRecords, active });
    } catch { res.status(503).json({ message: "Unable to refresh attendance. Please retry." }); }
  });

  app.get("/api/attendance/today", deps.requireAuth, async (req, res) => {
    const userId = deps.firstString(req.query.user_id);
    if (!userId) {
      res.status(400).json({ message: "user_id query is required" });
      return;
    }
    if (!deps.ensureUserMatch(req, userId)) {
      res.status(403).json({ message: "Not authorized for this user records" });
      return;
    }
    const records = deps.isMySqlStateEnabled()
      ? await deps
          .listAttendanceTodayFromMySql(userId)

      : await deps.storage.getAttendanceToday(userId);
    res.json(records);
  });

  app.get("/api/attendance/company/today", deps.requireAuth, async (req, res) => {
    try {
      if (!["admin", "hr", "manager"].includes(req.auth?.role || "")) {
        res.status(403).json({ message: "Company attendance requires a supervisor role" }); return;
      }
      const requestUser = deps.getRequestUser(req);
      const requestedCompanyId = deps.normalizeWhitespace(
        typeof req.query.company_id === "string" ? req.query.company_id : "",
      );
      const wantsAllCompanies =
        req.query.allCompanies === "1" || req.query.allCompanies === "true";
      const canListAllCompanies = wantsAllCompanies && req.auth?.role === "admin";
      const allowedCompanyIds = new Set(
        deps.normalizeCompanyIds(
          requestUser?.companyIds || (requestUser?.companyId ? [requestUser.companyId] : []),
        ),
      );
      const canUseRequestedCompany =
        requestedCompanyId &&
        (requestUser?.role === "admin" || allowedCompanyIds.has(requestedCompanyId));
      if (requestedCompanyId && !canUseRequestedCompany) { res.status(403).json({ message: "Company access denied" }); return; }
      const companyId =
        canListAllCompanies
          ? ""
          : (canUseRequestedCompany ? requestedCompanyId : "") ||
            (await deps.resolveRequestCompanyId(req)) ||
            requestUser?.companyId ||
            deps.defaultCompanyId;

      const requestedDate = deps.normalizeWhitespace(
        typeof req.query.date === "string" ? req.query.date : "",
      );
      const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : undefined;
      const month = typeof req.query.month === "string" ? req.query.month : "";
      if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) { res.status(400).json({ message: "Invalid month" }); return; }
      const start = month ? `${month}-01` : dateKey;
      const end = month ? `${month}-${new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate()}` : dateKey;
      const records = deps.isMySqlStateEnabled()
        ? await deps.listAttendanceTodayFromMySqlAll(companyId, start, end)
        : await deps.storage.getCompanyAttendanceForDate(companyId, dateKey || toMumbaiDateKey(new Date()));
      res.json(records);
    } catch (error) {
      console.error("Failed to list company attendance today", error);
      res.status(500).json({ message: "Failed to list company attendance" });
    }
  });

  app.get("/api/attendance/history", deps.requireAuth, async (req, res) => {
    const userId = deps.firstString(req.query.user_id);
    if (!userId) {
      res.status(400).json({ message: "user_id query is required" });
      return;
    }
    if (!deps.ensureUserMatch(req, userId)) {
      res.status(403).json({ message: "Not authorized for this user records" });
      return;
    }
    const requestedDate = deps.normalizeWhitespace(
      typeof req.query.date === "string" ? req.query.date : "",
    );
    const limitRaw = Number(typeof req.query.limit === "string" ? req.query.limit : "200");
    const limit = Number.isFinite(limitRaw)
      ? Math.max(1, Math.min(2000, Math.trunc(limitRaw)))
      : null;
    const records = deps.isMySqlStateEnabled()
      ? await (requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
          ? deps
              .listAttendanceForUserDateFromMySql(userId, requestedDate)

          : deps
              .listAttendanceHistoryFromMySql(userId, limit || 200)
              )
      : await deps.storage.getAttendanceHistory(userId);
    const responseRecords = limit ? records.slice(0, limit) : records;
    res.json(responseRecords);
  });
}
