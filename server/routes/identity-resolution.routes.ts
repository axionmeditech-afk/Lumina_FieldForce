import type { Express,RequestHandler } from 'express';
import type { Pool } from 'mysql2/promise';
import { authorizeIdentityAdministrator,commitIdentityResolution,IdentityResolutionError,parseIdentityResolution,previewIdentityResolution } from '../services/identity-resolution';
export function registerIdentityResolutionRoutes(app:Express,deps:{ requireAuth:RequestHandler;getMySqlPool:()=>Promise<Pool> }) {
  const admin:RequestHandler=async(req,res,next)=>{
    if(req.auth?.role!=='admin') { res.status(403).json({ message:'Administrator access is required.' }); return; }
    try { await authorizeIdentityAdministrator(await deps.getMySqlPool(),String(req.auth.sub)); next(); }
    catch(error){ res.status(error instanceof IdentityResolutionError ? error.status : 503).json({ message:error instanceof IdentityResolutionError ? error.message : 'Administrator access could not be verified.' }); }
  };
  app.get('/api/admin/identity-resolution/:sourceId',deps.requireAuth,admin,async(req,res)=>{
    try { res.set('Cache-Control','no-store').json(await previewIdentityResolution(await deps.getMySqlPool(),String(req.params.sourceId))); }
    catch(error){ res.status(error instanceof IdentityResolutionError ? error.status : 503).json({ message:error instanceof IdentityResolutionError ? error.message : 'Identity preview is unavailable.' }); }
  });
  app.post('/api/admin/identity-resolution',deps.requireAuth,admin,async(req,res)=>{
    try { res.json(await commitIdentityResolution(await deps.getMySqlPool(),String(req.auth?.sub),parseIdentityResolution(req.body))); }
    catch(error){ res.status(error instanceof IdentityResolutionError ? error.status : 503).json({ message:error instanceof IdentityResolutionError ? error.message : 'Identity decision could not be confirmed. Retry the same decision or reload its history.' }); }
  });
}
