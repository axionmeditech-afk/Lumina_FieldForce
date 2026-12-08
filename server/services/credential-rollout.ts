import type {Express,RequestHandler} from 'express';

/** Operator attestation, not proof that legacy servers have stopped. */
export function isCredentialCutoverPending(env: Partial<NodeJS.ProcessEnv>): boolean {
  return (env.NODE_ENV === 'production' || env.RENDER === 'true')
    && env.LFF_CREDENTIAL_CUTOVER !== 'account-owned-v1';
}

/** Keep the process/established sessions available; do not enable incompatible auth writes. */
export function registerCredentialRolloutGuard(app: Express, env: Partial<NodeJS.ProcessEnv>): void {
  const guard: RequestHandler = (req,res,next) => {
    if (['GET','HEAD','OPTIONS'].includes(req.method) || !isCredentialCutoverPending(env)) {
      next(); return;
    }
    res.set('Cache-Control','no-store').set('Retry-After','60').status(503).json({
      code:'CREDENTIAL_CUTOVER_PENDING',
      message:'Sign-in and account credential changes are temporarily unavailable during a server update. Please try again later or contact your administrator.',
    });
  };
  app.use([
    '/api/auth/login', '/api/auth/token', '/api/auth/access-request',
    '/api/admin/access-requests/:id/review', '/api/admin/create-admin',
    '/api/users/:id/credentials',
  ], guard);
}
