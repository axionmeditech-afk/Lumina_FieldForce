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
      const employees = await deps.listEmployeesFromMySql();
      if (!employees.some((employee: any) => String(employee.id) === userId)) {
        res.status(404).json({ message: "Employee not found in the assigned workspace roster." }); return;
      }
      const enabled = await saveAutoCheckoutPolicy(await deps.getMySqlPool(), userId, req.body.enabled, String(req.auth?.sub || "admin"));
      res.json({ userId, enabled });
    } catch (error) {
      res.status(503).json({ message: error instanceof Error ? error.message : "Unable to save auto-checkout setting." });
    }
  });
}
