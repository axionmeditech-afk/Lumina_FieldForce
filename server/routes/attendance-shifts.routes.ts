import type { Express } from "express";
import { normalizeWorkspaceShift, workspaceShiftForUser } from "../services/attendance-shifts";

export function registerAttendanceShiftRoutes(app: Express, deps: Record<string, any>) {
  app.get("/api/attendance/shift", deps.requireAuth, async (req, res) => {
    const userId = String(req.auth?.sub || "").trim();
    const active = userId ? await deps.findActiveAttendanceInMySql(userId) : null;
    const companyId = String(active?.companyId || await deps.resolveRequestCompanyId(req) || "").trim();
    if (!companyId) { res.json({ shift: null }); return; }
    const profiles = await deps.listCompanyProfilesFromMySqlRaw();
    const profile = profiles.find((item: any) => item.id === companyId);
    const settings = normalizeWorkspaceShift(profile?.attendanceShift);
    const requestUser = deps.getRequestUser(req);
    res.json({ shift: profile ? workspaceShiftForUser(companyId, userId, String(requestUser?.name || "Employee"), settings) : null });
  });

}
