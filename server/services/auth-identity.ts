import type {Pool,PoolConnection} from 'mysql2/promise';
import {canonicalAccountId,IdentityRecoveryError,recoverAccountIdentity} from './identity-recovery';
type Database=Pick<Pool|PoolConnection,'query'>;

/** Credentials use a complete identifier. A token uses its subject, never its email. */
export async function readAuthIdentity(db:Database,input:{subject?:string;identifier?:string}):Promise<any|null> {
  let predicate:string,params:string[];
  if(input.subject) {
    const direct=canonicalAccountId(input.subject);
    const id=/^\d+$/.test(direct) ? direct : (await recoverAccountIdentity(db,input.subject)).canonicalId;
    if(!/^\d+$/.test(id)) {
      const [apps]=await db.query<any[]>("SELECT * FROM lff_users WHERE id=? AND approval_status='approved' LIMIT 1",[id]);
      let owner=apps[0];
      if(!owner && id.startsWith('access_')) {
        const [requests]=await db.query<any[]>("SELECT * FROM lff_access_requests WHERE id=? AND status='approved' LIMIT 1",[id.slice(7)]);
        if(requests[0]) owner={...requests[0],role:requests[0].approved_role||requests[0].requested_role};
      }
      if(!owner) return null;
      const role=String(owner.role||'employee');
      return {...owner,rowid:id,login:owner.login||id,firstname:owner.name||id,lastname:'',statut:1,
        admin:role==='admin'?1:0,job:role,employee_category:role==='salesperson'?'on_field':'fixed_location'};
    }
    predicate='u.rowid=?';params=[id];
  } else {
    const identifier=String(input.identifier||'').trim().toLowerCase();
    if(!identifier) return null;
    predicate='(u.email=? OR u.login=?)';params=[identifier,identifier];
  }
  let rows:any[];
  try {
    [rows]=await db.query<any[]>(`SELECT u.*,(SELECT p.employee_category FROM nmy5_hrm_employee_profile p
      WHERE p.fk_user=u.rowid LIMIT 1) AS employee_category FROM nmy5_user u WHERE ${predicate} LIMIT 2`,params);
  } catch(error) {
    if((error as {code?:string}).code!=='ER_NO_SUCH_TABLE') throw error;
    [rows]=await db.query<any[]>(`SELECT u.* FROM nmy5_user u WHERE ${predicate} LIMIT 2`,params);
  }
  if(rows.length>1) throw new IdentityRecoveryError('Multiple accounts match this sign-in identity. Ask an administrator to review it.');
  if(!rows.length && input.subject) {
    const recovered=await recoverAccountIdentity(db,input.subject);
    if(recovered.canonicalId!==canonicalAccountId(input.subject)) return readAuthIdentity(db,{subject:recovered.canonicalId});
  }
  return rows[0]||null;
}

/** The legacy secure-credential table is email-keyed; do not share a secret across owners. */
// LOCK IN SHARE MODE retains shared locking on both MySQL 8 and MariaDB 10.11.
export async function assertCredentialEmailOwner(db:Database,id:string,email:string,locked=false):Promise<void> {
  const [rows]=await db.query<any[]>('SELECT rowid FROM nmy5_user WHERE LOWER(TRIM(email))=? LIMIT 2'+(locked?' LOCK IN SHARE MODE':''),[email.trim().toLowerCase()]);
  if(!rows.length && email.toLowerCase().endsWith('@dolibarr.local')) {
    const [owners]=await db.query<any[]>('SELECT rowid,email,login FROM nmy5_user WHERE rowid=?',[canonicalAccountId(id)]);
    const owner=owners[0];
    if(owner && !String(owner.email||'').trim() && `${String(owner.login||'').trim().toLowerCase()}@dolibarr.local`===email.trim().toLowerCase()) return;
  }
  if(rows.length!==1 || String(rows[0].rowid)!==canonicalAccountId(id)) {
    throw new IdentityRecoveryError('Credential ownership needs administrator review. No session was created.');
  }
}
