import type { Express } from "express";
import { isTrackingEnabled, listTrackingPolicies, saveTrackingPolicy } from "../services/tracking-policy";

export function registerTrackingPolicyRoutes(app: Express, deps: Record<string, any>): void {
  app.get("/api/field-tracking/policy", deps.requireAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const userId = String(req.auth?.sub || "").trim();
      if (!userId) { res.status(401).json({ message: "Sign in required." }); return; }
      res.json({ enabled: await isTrackingEnabled(await deps.getMySqlPool(), userId) });
    } catch (error) {
      res.status(503).json({ message: error instanceof Error ? error.message : "Unable to load tracking setting." });
    }
  });

  app.get("/api/admin/tracking-policies", deps.requireAuth, deps.requireRoles("admin"), async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json({ policies: await listTrackingPolicies(await deps.getMySqlPool()) });
    } catch (error) {
      res.status(503).json({ message: error instanceof Error ? error.message : "Unable to load tracking settings." });
    }
  });

  app.put("/api/admin/tracking-policies/:userId", deps.requireAuth, deps.requireRoles("admin"), async (req, res) => {
    const userId = String(req.params.userId || "").trim();
    if (!userId || userId.length > 64 || typeof req.body?.enabled !== "boolean") {
      res.status(400).json({ message: "Select a user and an ON/OFF setting." }); return;
    }
    try {
      const canonicalId = /^dolibarr_(\d+)$/i.exec(userId)?.[1] || userId;
      const pool = await deps.getMySqlPool();
      const [dolibarrRows] = /^\d+$/.test(canonicalId)
        ? await pool.query("SELECT rowid FROM nmy5_user WHERE rowid=? AND statut=1 LIMIT 1", [canonicalId])
        : [[]];
      if (!dolibarrRows.length) {
        const users = await deps.listEmployeesFromMySql();
        const exists = users.some((item: any) => String(item.id) === canonicalId || String(item.id) === userId);
        if (!exists) { res.status(404).json({ message: "User not found. Refresh the list and retry." }); return; }
      }
      const enabled = await saveTrackingPolicy(pool, canonicalId, req.body.enabled, String(req.auth?.sub || "admin"));
      res.json({ userId: canonicalId, enabled });
    } catch (error) {
      res.status(503).json({ message: error instanceof Error ? error.message : "Unable to save tracking setting." });
    }
  });
}
