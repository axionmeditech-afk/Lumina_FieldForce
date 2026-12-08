import type {AppUser} from '@/lib/types';
import {IdentityRecoveryError} from './identity-recovery';

const profiles = new WeakMap<object,AppUser>();
export const getVerifiedRequestUser = (request:object):AppUser|null => profiles.get(request)||null;
export function canReceiveWorkspaceUpdates(user:AppUser|null|undefined,companyId:string|null|undefined):boolean {
  return Boolean(user && user.approvalStatus==='approved' && ['admin','hr','manager'].includes(user.role)
    && companyId && [...user.companyIds||[],user.companyId].includes(companyId));
}

/** One fresh account snapshot per authenticated HTTP request; no cross-request access cache. */
export function createCurrentAccountAuth(
  verifySession:(req:any,res:any,next:()=>void)=>void|Promise<void>,
  loadProfile:(subject:string)=>Promise<{user:AppUser}|null>,
) {
  return async(req:any,res:any,next:()=>void):Promise<void>=>{
    let verified=false;
    await verifySession(req,res,()=>{verified=true;});
    if(!verified) return;
    try {
      const record=await loadProfile(req.auth?.sub||'');
      if(!record || record.user.approvalStatus!=='approved') {
        res.status(401).json({message:'Account access ended. Sign in again or contact your administrator.'});return;
      }
      profiles.set(req,record.user);
      req.auth={...req.auth,role:record.user.role};
    } catch(error) {
      const conflict=error instanceof IdentityRecoveryError;
      res.status(conflict?409:503).json({code:conflict?'IDENTITY_CONFLICT':'IDENTITY_UNAVAILABLE',
        message:conflict?'Account identity needs administrator review.':'Account access could not be verified. Please retry.'});return;
    }
    next();
  };
}
