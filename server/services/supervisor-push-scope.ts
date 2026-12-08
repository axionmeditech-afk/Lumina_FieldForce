import type {Pool,PoolConnection} from 'mysql2/promise';
import {recoverAccountIdentity,IdentityRecoveryError} from './identity-recovery';
import {ensureAccountControlTables,assertAccountEnabled,AccountDisabledError} from './account-controls';
import {ensureUserWorkspaceAccessTable} from './user-workspace-access';
import type {PushRegistration} from './push-receipts';

function parseAccess(raw:unknown):string[]|null {
  try {const value=typeof raw==='string'?JSON.parse(raw):raw;
    return Array.isArray(value)&&value.every(id=>typeof id==='string'&&id.trim())?[...new Set<string>(value)]:null;
  }catch{return null;}
}
export function hasSupervisorRole(row:any):boolean {
  if(!row||Number(row.statut)!==1)return false;
  return Number(row.admin)===1||['admin','hr','human resources','manager'].includes(String(row.job||'').trim().toLowerCase());
}
async function canReceive(conn:PoolConnection,userId:string,companyId:string):Promise<boolean> {
  const identity=await recoverAccountIdentity(conn,userId);
  await assertAccountEnabled(conn,identity.aliases);
  let role:any;
  if(/^\d+$/.test(identity.canonicalId)) {
    const [rows]=await conn.query<any[]>('SELECT admin,job,statut FROM nmy5_user WHERE rowid=?',[identity.canonicalId]);role=rows[0];
  } else {
    const [apps]=await conn.query<any[]>("SELECT role FROM lff_users WHERE id=? AND approval_status='approved'",[identity.canonicalId]);
    if(apps[0])role={job:apps[0].role,statut:1};
    else if(identity.canonicalId.startsWith('access_')) {
      const [requests]=await conn.query<any[]>("SELECT approved_role FROM lff_access_requests WHERE id=? AND status='approved'",[identity.canonicalId.slice(7)]);
      if(requests[0])role={job:requests[0].approved_role,statut:1};
    }
  }
  if(!hasSupervisorRole(role))return false;
  const [access]=await conn.query<any[]>(`SELECT user_id,company_ids_json FROM lff_user_workspace_access WHERE user_id IN (${identity.aliases.map(()=>'?').join(',')})`,identity.aliases);
  const canonical=access.find(row=>row.user_id===identity.canonicalId);
  if(canonical)return Boolean(parseAccess(canonical.company_ids_json)?.includes(companyId));
  // Legacy aliases must agree; registration company and shared email are never access proof.
  const scopes=access.map(row=>parseAccess(row.company_ids_json));
  if(!scopes.length||scopes.some(ids=>ids===null))return false;
  const keys=scopes.map(ids=>JSON.stringify([...ids!].sort()));
  return new Set(keys).size===1&&scopes[0]!.includes(companyId);
}
const registrationStamp=(value:unknown)=>value instanceof Date?value.toISOString():String(value||'');
/** Recheck current owner, registration, role and workspace immediately before provider handoff. */
export async function authorizedSupervisorRegistrations(pool:Pool,companyId:string,expected:PushRegistration[]):Promise<PushRegistration[]> {
  if(!companyId||!expected.length)return [];
  await ensureAccountControlTables(pool);await ensureUserWorkspaceAccessTable(pool);
  const conn=await pool.getConnection();
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await conn.beginTransaction();
    const [companies]=await conn.query<any[]>('SELECT id FROM lff_companies WHERE id=?',[companyId]);
    if(!companies.length){await conn.commit();return [];}
    const [current]=await conn.query<any[]>(`SELECT push_token,user_id,device_id,last_seen_at FROM lff_push_devices
      WHERE active=1 AND company_id=? AND push_token IN (${expected.map(()=>'?').join(',')})`,[companyId,...expected.map(row=>row.push_token)]);
    const byToken=new Map(expected.map(row=>[row.push_token,row]));
    const allowed=new Map<string,boolean>();const result:PushRegistration[]=[];
    for(const row of current) {
      const before=byToken.get(row.push_token);
      if(!before||before.user_id!==row.user_id||before.device_id!==row.device_id||registrationStamp(before.last_seen_at)!==registrationStamp(row.last_seen_at))continue;
      if(!allowed.has(row.user_id)) {
        try {allowed.set(row.user_id,await canReceive(conn,row.user_id,companyId));}
        catch(error) {if(error instanceof IdentityRecoveryError||error instanceof AccountDisabledError)allowed.set(row.user_id,false);else throw error;}
      }
      if(allowed.get(row.user_id))result.push(row);
    }
    await conn.commit();return result;
  }catch(error){await conn.rollback();throw error;}finally{conn.release();}
}
