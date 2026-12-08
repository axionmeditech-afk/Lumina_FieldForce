import { registerCredentialRolloutGuard, isCredentialMaintenanceEnabled } from "./services/credential-rollout";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import { registerRoutes } from "./routes";
import * as fs from "fs";
import * as path from "path";

const app = express();
const log = console.log;

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

const MAX_LOGGED_JSON_PREVIEW = 240;

function summarizeJsonForLogs(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    if (!json) return "";
    if (json.length <= MAX_LOGGED_JSON_PREVIEW) {
      return json;
    }

    if (Array.isArray(value)) {
      return JSON.stringify({
        type: "array",
        length: value.length,
        preview: value.slice(0, 2),
      });
    }

    if (value && typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>);
      const preview = Object.fromEntries(entries.slice(0, 6));
      return JSON.stringify({
        type: "object",
        keys: entries.length,
        preview,
      });
    }

    return `${json.slice(0, MAX_LOGGED_JSON_PREVIEW - 1)}…`;
  } catch {
    return "[unserializable-json]";
  }
}

function setupCors(app: express.Application) {
  app.use((req, res, next) => {
    const origins = new Set<string>();

    if (process.env.REPLIT_DEV_DOMAIN) {
      origins.add(`https://${process.env.REPLIT_DEV_DOMAIN}`);
    }

    if (process.env.REPLIT_DOMAINS) {
      process.env.REPLIT_DOMAINS.split(",").forEach((d: string) => {
        origins.add(`https://${d.trim()}`);
      });
    }

    const origin = req.header("origin");

    // Allow localhost origins for Expo web development (any port)
    const isLocalhost =
      origin?.startsWith("http://localhost:") ||
      origin?.startsWith("http://127.0.0.1:");

    if (origin && (origins.has(origin) || isLocalhost)) {
      res.header("Access-Control-Allow-Origin", origin);
      res.header(
        "Access-Control-Allow-Methods",
        "GET, POST, PUT, DELETE, OPTIONS",
      );
      res.header(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-File-Name, X-Attachment-Type",
      );
      res.header("Access-Control-Allow-Credentials", "true");
    }

    if (req.method === "OPTIONS") {
      return res.sendStatus(200);
    }

    next();
  });
}

function setupBodyParsing(app: express.Application) {
  app.use(
    express.json({
      limit: "5mb",
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );

  app.use(express.urlencoded({ extended: false, limit: "5mb" }));
}

function setupRequestLogging(app: express.Application) {
  app.use((req, res, next) => {
    const start = Date.now();
    const path = req.path;
    let capturedJsonResponse: Record<string, unknown> | undefined = undefined;

    const originalResJson = res.json;
    res.json = function (bodyJson, ...args) {
      capturedJsonResponse = bodyJson;
      return originalResJson.apply(res, [bodyJson, ...args]);
    };

    res.on("finish", () => {
      if (!path.startsWith("/api")) return;

      const duration = Date.now() - start;

      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${summarizeJsonForLogs(capturedJsonResponse)}`;
      }

      if (logLine.length > 80) {
        logLine = logLine.slice(0, 79) + "…";
      }

      log(logLine);
    });

    next();
  });
}

function getAppName(): string {
  try {
    const appJsonPath = path.resolve(process.cwd(), "app.json");
    const appJsonContent = fs.readFileSync(appJsonPath, "utf-8");
    const appJson = JSON.parse(appJsonContent);
    return appJson.expo?.name || "App Landing Page";
  } catch {
    return "App Landing Page";
  }
}

function serveExpoManifest(platform: string, res: Response) {
  const manifestPath = path.resolve(
    process.cwd(),
    "static-build",
    platform,
    "manifest.json",
  );

  if (!fs.existsSync(manifestPath)) {
    return res
      .status(404)
      .json({ error: `Manifest not found for platform: ${platform}` });
  }

  res.setHeader("expo-protocol-version", "1");
  res.setHeader("expo-sfv-version", "0");
  res.setHeader("content-type", "application/json");

  const manifest = fs.readFileSync(manifestPath, "utf-8");
  res.send(manifest);
}

function serveLandingPage({
  req,
  res,
  landingPageTemplate,
  appName,
}: {
  req: Request;
  res: Response;
  landingPageTemplate: string;
  appName: string;
}) {
  const forwardedProto = req.header("x-forwarded-proto");
  const protocol = forwardedProto || req.protocol || "https";
  const forwardedHost = req.header("x-forwarded-host");
  const host = forwardedHost || req.get("host");
  const baseUrl = `${protocol}://${host}`;
  const expsUrl = `${host}`;

  log(`baseUrl`, baseUrl);
  log(`expsUrl`, expsUrl);

  const html = landingPageTemplate
    .replace(/BASE_URL_PLACEHOLDER/g, baseUrl)
    .replace(/EXPS_URL_PLACEHOLDER/g, expsUrl)
    .replace(/APP_NAME_PLACEHOLDER/g, appName);

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(200).send(html);
}

function configureExpoAndLanding(app: express.Application) {
  const templatePath = path.resolve(
    process.cwd(),
    "server",
    "templates",
    "landing-page.html",
  );
  const landingPageTemplate = fs.readFileSync(templatePath, "utf-8");
  const appName = getAppName();

  log("Serving static Expo files with dynamic manifest routing");

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith("/api")) {
      return next();
    }

    if (req.path !== "/" && req.path !== "/manifest") {
      return next();
    }

    const platform = req.header("expo-platform");
    if (platform && (platform === "ios" || platform === "android")) {
      return serveExpoManifest(platform, res);
    }

    if (req.path === "/") {
      return serveLandingPage({
        req,
        res,
        landingPageTemplate,
        appName,
      });
    }

    next();
  });

  app.use("/assets", express.static(path.resolve(process.cwd(), "assets")));
  app.use(express.static(path.resolve(process.cwd(), "static-build/web")));
  app.use(express.static(path.resolve(process.cwd(), "static-build")));

  // Fallback for SPA routing in web
  app.get(/^(?!\/api|\/assets).*/, (req, res, next) => {
    const webIndex = path.resolve(process.cwd(), "static-build/web/index.html");
    if (fs.existsSync(webIndex)) {
      return res.sendFile(webIndex);
    }
    next();
  });

  log("Expo routing: Checking expo-platform header on / and /manifest");
}

function setupErrorHandler(app: express.Application) {
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const error = err as {
      status?: number;
      statusCode?: number;
      message?: string;
      code?: string;
      type?: string;
    };

    const isRequestAborted =
      error.code === "ECONNABORTED" ||
      error.type === "request.aborted" ||
      /request aborted/i.test(error.message || "");
    const status = isRequestAborted ? 499 : error.status || error.statusCode || 500;
    const message = isRequestAborted ? "Request aborted by client." : error.message || "Internal Server Error";

    if (isRequestAborted) {
      console.warn("Request aborted by client.");
    } else {
      console.error("Internal Server Error:", err);
    }

    if (res.headersSent) {
      return next(err);
    }

    return res.status(status).json({ message });
  });
}

(async () => {
  setupCors(app);
  setupBodyParsing(app);
  setupRequestLogging(app);
  registerCredentialRolloutGuard(app, process.env);
  if (isCredentialMaintenanceEnabled(process.env)) {
    console.warn('[auth] Explicit authentication maintenance enabled: sign-in/account credential writes return 503; server startup and existing-session routes remain available. See docs/AUTH_CREDENTIAL_MIGRATION.md.');
  }

  configureExpoAndLanding(app);

  const server = await registerRoutes(app);

  setupErrorHandler(app);

  const port = parseInt(process.env.PORT || "5000", 10);
  const hostCandidates =
    process.platform === "win32" ? ["0.0.0.0", "127.0.0.1"] : ["0.0.0.0"];

  const listenWithFallback = (hostIndex: number) => {
    const host = hostCandidates[hostIndex] || hostCandidates[0];
    const listenOptions =
      process.platform === "win32"
        ? {
            port,
            host,
          }
        : {
            port,
            host,
            reusePort: true,
          };

    const onError = (error: NodeJS.ErrnoException) => {
      const canFallback =
        (error?.code === "ENOTSUP" || error?.code === "EADDRNOTAVAIL") &&
        hostIndex < hostCandidates.length - 1;
      if (canFallback) {
        console.warn(
          `[server] listen failed on ${host}:${port} (${error.code}). Trying ${
            hostCandidates[hostIndex + 1]
          }...`
        );
        listenWithFallback(hostIndex + 1);
        return;
      }
      console.error(`[server] failed to listen on ${host}:${port}`, error);
      process.exit(1);
    };

    server.once("error", onError);
    server.listen(listenOptions, () => {
      server.off("error", onError);
      log(`express server serving on ${host}:${port}`);
    });
  };

  listenWithFallback(0);
})();
