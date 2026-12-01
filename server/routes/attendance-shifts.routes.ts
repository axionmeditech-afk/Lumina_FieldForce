import type { Express } from "express";
import { z } from "zod";
import { listAttendanceShifts, normalizeWorkspaceShift, upsertAttendanceShift, workspaceShiftForUser } from "../services/attendance-shifts";

const shiftSchema = z.object({
  userName: z.string().trim().min(1).max(191),
  companyId: z.string().trim().min(1).max(64),
  timezone: z.literal("Asia/Kolkata").default("Asia/Kolkata"),
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  workingDays: z.array(z.number().int().min(0).max(6)).min(1).max(7).refine((days) => new Set(days).size === days.length, "Working days must be unique."),
  checkInReminderMinutes: z.number().int().min(10).max(60).default(15),
  checkoutReminderMinutes: z.number().int().min(1).max(60).default(10),
  autoCloseMinutes: z.number().int().min(30).max(720).default(120),
  active: z.boolean().default(true),
});

export function registerAttendanceShiftRoutes(app: Express, deps: Record<string, any>) {
  app.get("/api/attendance/shift", deps.requireAuth, async (req, res) => {
    const userId = String(req.auth?.sub || "").trim();
    const active = userId ? await deps.findActiveAttendanceInMySql(userId) : null;
    const companyId = String(active?.companyId || await deps.resolveRequestCompanyId(req) || "").trim();
    if (!companyId) { res.json({ shift: null }); return; }
    const shifts = await listAttendanceShifts(await deps.getMySqlPool(), companyId);
    const override = shifts.find((shift) => shift.userId === userId || shift.userId.replace(/^dolibarr_/i, "") === userId.replace(/^dolibarr_/i, ""));
    if (override) { res.json({ shift: override }); return; }
    const profiles = await deps.listCompanyProfilesFromMySqlRaw();
    const profile = profiles.find((item: any) => item.id === companyId);
    const settings = normalizeWorkspaceShift(profile?.attendanceShift);
    const requestUser = deps.getRequestUser(req);
    res.json({ shift: profile ? workspaceShiftForUser(companyId, userId, String(requestUser?.name || "Employee"), settings) : null });
  });

  app.get("/api/attendance/shifts", deps.requireAuth, deps.requireRoles("admin", "hr"), async (req, res) => {
    const companyId = String(req.query.companyId || await deps.resolveRequestCompanyId(req) || "").trim();
    if (!companyId) { res.status(400).json({ message: "Select a workspace first." }); return; }
    const requestUser = deps.getRequestUser(req);
    const allowedCompanies = new Set(deps.normalizeCompanyIds(requestUser?.companyIds || (requestUser?.companyId ? [requestUser.companyId] : [])));
    if (req.auth?.role !== "admin" && !allowedCompanies.has(companyId)) { res.status(403).json({ message: "Workspace access denied." }); return; }
    res.json({ items: await listAttendanceShifts(await deps.getMySqlPool(), companyId) });
  });

  app.put("/api/attendance/shifts/:userId", deps.requireAuth, deps.requireRoles("admin", "hr"), async (req, res) => {
    const parsed = shiftSchema.safeParse(req.body);
    const userId = String(req.params.userId || "").trim();
    if (!parsed.success || !userId) { res.status(400).json({ message: "Enter a valid employee shift.", issues: parsed.success ? [] : parsed.error.issues }); return; }
    const allowedCompany = String(await deps.resolveRequestCompanyId(req) || "").trim();
    if (req.auth?.role !== "admin" && parsed.data.companyId !== allowedCompany) { res.status(403).json({ message: "Workspace access denied." }); return; }
    const employees = await deps.listEmployeesFromMySql();
    if (!employees.some((employee: any) => employee.companyId === parsed.data.companyId && String(employee.id).replace(/^dolibarr_/i, "") === userId.replace(/^dolibarr_/i, ""))) {
      res.status(400).json({ message: "Employee is not assigned to this workspace." }); return;
    }
    res.json(await upsertAttendanceShift(await deps.getMySqlPool(), { userId, ...parsed.data }));
  });
}
