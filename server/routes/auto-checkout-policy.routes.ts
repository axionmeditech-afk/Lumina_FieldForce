import { recoverAccountIdentity } from "../services/identity-recovery";
import type { Express } from "express";
import { isAutoCheckoutEnabled, listAutoCheckoutPolicies, saveAutoCheckoutPolicy } from "../services/auto-checkout-policy";

export function registerAutoCheckoutPolicyRoutes(app: Express, deps: Record<string, any>): void {
  app.get("/api/attendance/auto-checkout-policy", deps.requireAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const userId = String(req.auth?.sub || "").trim();
      if (!userId) { res.status(401).json({ message: "Sign in required." }); return; }
      res.json({ enabled: await isAutoCheckoutEnabled(await deps.getMySqlPool(), userId) });
    } catch (error) {
      res.status(503).json({ message: error instanceof Error ? error.message : "Unable to load auto-checkout setting." });
    }
  });

  app.get("/api/admin/auto-checkout-policies", deps.requireAuth, deps.requireRoles("admin"), async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json({ policies: await listAutoCheckoutPolicies(await deps.getMySqlPool()) });
    } catch (error) {
      res.status(503).json({ message: error instanceof Error ? error.message : "Unable to load auto-checkout settings." });
    }
  });

  app.put("/api/admin/auto-checkout-policies/:userId", deps.requireAuth, deps.requireRoles("admin"), async (req, res) => {
    const userId = String(req.params.userId || "").trim();
    if (!userId || userId.length > 64 || typeof req.body?.enabled !== "boolean") {
      res.status(400).json({ message: "Select a user and an ON/OFF setting." }); return;
    }
    try {
      const pool = await deps.getMySqlPool();
      const canonicalId = (await recoverAccountIdentity(pool, userId)).canonicalId;
      const [dolibarrRows] = /^\d+$/.test(canonicalId)
        ? await pool.query("SELECT rowid FROM nmy5_user WHERE rowid = ? AND statut = 1 LIMIT 1", [canonicalId])
        : [[]];
      if (!dolibarrRows.length) {
        const employees = await deps.listEmployeesFromMySql();
        let exists = employees.some((employee: any) => String(employee.id) === userId || String(employee.id) === canonicalId);
        if (!exists) {
          const [appRows] = await pool.query("SELECT id FROM lff_users WHERE id = ? AND approval_status = 'approved' LIMIT 1", [canonicalId]);
          exists = appRows.length > 0;
        }
        if (!exists && canonicalId.startsWith("access_")) {
          const [requestRows] = await pool.query("SELECT id FROM lff_access_requests WHERE id = ? AND status = 'approved' LIMIT 1", [canonicalId.slice(7)]);
          exists = requestRows.length > 0;
        }
        if (!exists) {
          res.status(404).json({ message: "Employee not found. Refresh the employee list and retry." }); return;
        }
      }
      const enabled = await saveAutoCheckoutPolicy(pool, canonicalId, req.body.enabled, String(req.auth?.sub || "admin"));
      res.json({ userId: canonicalId, enabled });
    } catch (error) {
      res.status(503).json({ message: error instanceof Error ? error.message : "Unable to save auto-checkout setting." });
    }
  });
}
