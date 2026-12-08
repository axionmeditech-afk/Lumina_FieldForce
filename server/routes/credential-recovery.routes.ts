import type {Express,RequestHandler} from 'express';
import type {Pool} from 'mysql2/promise';
import {previewCredentialRecovery,parseCredentialDecision,commitCredentialRecovery} from '../services/credential-recovery';
import {ensureAccountCredentialTables} from '../services/account-credentials';
import {AuthFlowError,authorizeAuthReviewer} from '../services/auth-registration';
import {IdentityRecoveryError} from '../services/identity-recovery';
import {attendanceConnection} from '../services/attendance-lock';
import {credentialRequestDigest} from '../auth';

export function registerCredentialRecoveryRoutes(app:Express,deps:{requireAuth:RequestHandler;getMySqlPool:()=>Promise<Pool>;
  prepare:()=>Promise<void>;withLock:<T>(id:string,work:()=>Promise<T>)=>Promise<T>;hash:(password:string)=>string;superusers:string[]}) {
  const failure=(res:any,error:unknown)=>{
    const status=error instanceof AuthFlowError?error.status:error instanceof IdentityRecoveryError?409:503;
    res.status(status).json({message:error instanceof AuthFlowError?error.message:status===409?'Account ownership requires review.':'Recovery could not be confirmed. Retry the same decision.'});
  };
  const admin:RequestHandler=(req,res,next)=>{if(req.auth?.role!=='admin'){res.status(403).json({message:'Administrator access is required.'});return;}next();};
  app.get('/api/users/:id/credentials',deps.requireAuth,admin,async(req,res)=>{
    try {
      const pool=await deps.getMySqlPool();
      // Authorization is repeated under row locks during the actual decision.
      const conn=await pool.getConnection();
      try {await authorizeAuthReviewer(conn,String(req.auth!.sub),[],false,deps.superusers);}finally{conn.release();}
      res.set('Cache-Control','no-store').json(await previewCredentialRecovery(pool,String(req.params.id)));
    }catch(error){failure(res,error);}
  });
  app.post('/api/users/:id/credentials',deps.requireAuth,admin,async(req,res)=>{
    try {
      const input=parseCredentialDecision(String(req.params.id),req.body);
      await deps.prepare();await ensureAccountCredentialTables(await deps.getMySqlPool());
      const result=await deps.withLock(input.userId,async()=>{
        const conn=attendanceConnection.getStore();if(!conn)throw Error('Database connection is required.');
        return commitCredentialRecovery(conn,String(req.auth!.sub),input,deps.hash,credentialRequestDigest,deps.superusers);
      });
      res.set('Cache-Control','no-store').json(result);
    }catch(error){failure(res,error);}
  });
}
