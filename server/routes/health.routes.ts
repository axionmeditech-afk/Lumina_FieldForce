import {isCredentialMaintenanceEnabled} from "../services/credential-rollout";
import type { Express } from "express";
import {
  getGeospatialProvider,
  isGeocoderConfigured,
  isRouterConfigured,
} from "@/server/services/field-geospatial";

export type HealthRouteDeps = {
  isMySqlStateEnabled: () => boolean;
};

export function registerHealthRoutes(app: Express, deps: HealthRouteDeps) {
  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      authMaintenance: isCredentialMaintenanceEnabled(process.env),
      edition: "attendance-geofencing",
      commit: process.env.RENDER_GIT_COMMIT || null,
      ts: new Date().toISOString(),
      mysqlStateEnabled: deps.isMySqlStateEnabled(),
      geospatialProvider: getGeospatialProvider(),
      routerConfigured: isRouterConfigured(),
      geocoderConfigured: isGeocoderConfigured(),
    });
  });
}
