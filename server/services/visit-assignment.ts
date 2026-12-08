import {createHash} from 'node:crypto';
import type {Pool,PoolConnection} from 'mysql2/promise';
import {recoverAccountIdentity,IdentityRecoveryError,type RecoveredIdentity} from './identity-recovery';
import {assertAccountEnabled,ensureAccountControlTables} from './account-controls';
import {ensureUserWorkspaceAccessTable} from './user-workspace-access';

export class VisitAssignmentScopeError extends Error { readonly status=403; }
export function assignmentWorkspaceAllowed(rows:{user_id:string;company_ids_json:unknown}[],id:string,company:string):boolean {
  const canonical=rows.find(row=>String(row.user_id)===id);
  const selected=canonical?[canonical]:rows;
  try {
    const scopes=selected.map(row=>{
      const ids=typeof row.company_ids_json==='string'?JSON.parse(row.company_ids_json):row.company_ids_json;
      if(!Array.isArray(ids)||!ids.every(id=>typeof id==='string'&&id.trim()))throw Error('Invalid access');
      return [...new Set<string>(ids)].sort();
    });
    return scopes.length>0&&new Set(scopes.map(ids=>JSON.stringify(ids))).size===1&&scopes[0].includes(company);
  }catch{return false;}
}
/** Same canonical DB advisory lock as Save Access/deactivation; commit before notifying. */
export async function withVisitAssignment<T>(pool:Pool,target:string,company:string,date:string,
  write:(conn:PoolConnection,identity:RecoveredIdentity,order:number)=>Promise<T>):Promise<T> {
  await ensureAccountControlTables(pool);await ensureUserWorkspaceAccessTable(pool);
  const initial=await recoverAccountIdentity(pool,target);
  const name='attendance:'+createHash('sha256').update(initial.canonicalId).digest('hex').slice(0,48);
  const conn=await pool.getConnection();let acquired=false;
  try {
    const [locks]=await conn.query<any[]>('SELECT GET_LOCK(?, 5) AS acquired',[name]);
    acquired=Number(locks[0]?.acquired)===1;
    if(!acquired)throw Error('Visit assignment is busy. Retry.');
    await conn.beginTransaction();
    const identity=await recoverAccountIdentity(conn,target);
    if(identity.canonicalId!==initial.canonicalId)throw new IdentityRecoveryError('Employee identity changed. Reload and retry.');
    const id=identity.canonicalId;
    const [accounts]=/^\d+$/.test(id)
      ?await conn.query<any[]>('SELECT rowid FROM nmy5_user WHERE rowid=? AND statut=1 FOR UPDATE',[id])
      :await conn.query<any[]>("SELECT id FROM lff_users WHERE id=? AND approval_status='approved' FOR UPDATE",[id]);
    if(!accounts.length) {
      if(!id.startsWith('access_'))throw new VisitAssignmentScopeError('An active assigned employee is required.');
      const [requests]=await conn.query<any[]>("SELECT id FROM lff_access_requests WHERE id=? AND status='approved' FOR UPDATE",[id.slice(7)]);
      if(!requests.length)throw new VisitAssignmentScopeError('An approved assigned employee is required.');
    }
    await assertAccountEnabled(conn,identity.aliases);
    const [companies]=await conn.query<any[]>('SELECT id FROM lff_companies WHERE id=? LOCK IN SHARE MODE',[company]);
    const placeholders=identity.aliases.map(()=>'?').join(',');
    const [access]=await conn.query<any[]>(`SELECT user_id,company_ids_json FROM lff_user_workspace_access WHERE user_id IN (${placeholders}) FOR UPDATE`,identity.aliases);
    if(!companies.length||!assignmentWorkspaceAllowed(access,id,company))throw new VisitAssignmentScopeError('Employee no longer has access to this workspace. Reload the roster.');
    // Include completed/cancelled visits so their positions are never reused.
    const [orders]=await conn.query<any[]>(`SELECT COALESCE(MAX(queue_order),0) AS last_order FROM lff_place_assignments WHERE company_id=? AND employee_id IN (${placeholders}) AND scheduled_date=?`,[company,...identity.aliases,date]);
    const order=Number(orders[0]?.last_order||0)+1;
    if(!Number.isSafeInteger(order)||order>2147483647)throw Error('Visit queue capacity exceeded.');
    const result=await write(conn,identity,order);await conn.commit();return result;
  }catch(error){await conn.rollback();throw error;}finally{
    if(acquired){try{await conn.query('SELECT RELEASE_LOCK(?)',[name]);}catch{conn.destroy();}}
    conn.release();
  }
}
