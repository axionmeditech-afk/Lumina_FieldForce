import type {Express,RequestHandler} from 'express';

/** Maintenance is an explicit operator choice; missing deployment flags never disable auth. */
export function isCredentialMaintenanceEnabled(env: Partial<NodeJS.ProcessEnv>): boolean {
  return env.LFF_AUTH_MAINTENANCE === 'true';
}

/** Optional planned maintenance; normal handlers retain their own authorization checks. */
export function registerCredentialRolloutGuard(app: Express, env: Partial<NodeJS.ProcessEnv>): void {
  const guard: RequestHandler = (req,res,next) => {
    if (['GET','HEAD','OPTIONS'].includes(req.method) || !isCredentialMaintenanceEnabled(env)) {
      next(); return;
    }
    res.set('Cache-Control','no-store').set('Retry-After','60').status(503).json({
      code:'AUTH_MAINTENANCE',
      message:'Sign-in and account credential changes are temporarily unavailable during scheduled maintenance. Please try again later or contact your administrator.',
    });
  };
  app.use([
    '/api/auth/login', '/api/auth/token', '/api/auth/access-request',
    '/api/admin/access-requests/:id/review', '/api/admin/create-admin',
    '/api/users/:id/credentials',
  ], guard);
}
