import { createHash } from 'node:crypto';
import type { Pool,PoolConnection } from 'mysql2/promise';
import { identityEvidenceHash,reviewableIdentitySources,type IdentityGroup } from './identity-resolution-core';
import { recoverAccountIdentity,loadReviewedIdentityGroup } from './identity-recovery';
export class IdentityResolutionError extends Error { constructor(public status:number,message:string){ super(message); } }
/** A JWT's old admin claim must not authorize a new historical-ownership decision. */
export async function authorizeIdentityAdministrator(db:Pick<Pool|PoolConnection,'query'>,actorId:string,locked=false):Promise<void> {
  const identity=await recoverAccountIdentity(db,actorId);
  const suffix=locked ? ' LOCK IN SHARE MODE' : '';
  if (/^\d+$/.test(identity.canonicalId)) {
    const [rows]=await db.query<any[]>('SELECT admin,statut FROM nmy5_user WHERE rowid=?'+suffix,[identity.canonicalId]);
    if (Number(rows[0]?.admin)===1 && Number(rows[0]?.statut)===1) return;
  } else {
    const [rows]=await db.query<any[]>("SELECT role FROM lff_users WHERE id=? AND approval_status='approved'"+suffix,[identity.canonicalId]);
    if (rows[0]?.role==='admin') return;
  }
  throw new IdentityResolutionError(403,'Current administrator access is required. Sign in again or contact an administrator.');
}
const ready=new WeakMap<Pool,Promise<void>>();
export async function ensureIdentityResolutionTables(pool:Pool):Promise<void> {
  if (!ready.has(pool)) ready.set(pool,(async()=>{
    await pool.execute(`CREATE TABLE IF NOT EXISTS lff_identity_resolutions (
      source_id VARCHAR(64) PRIMARY KEY,canonical_id VARCHAR(64) NOT NULL,email VARCHAR(255) NOT NULL,
      evidence_hash CHAR(64) NOT NULL,decision_id VARCHAR(64) NOT NULL,updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY idx_identity_target(canonical_id),KEY idx_identity_email(email)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.execute(`CREATE TABLE IF NOT EXISTS lff_identity_resolution_audit (
      request_id VARCHAR(64) PRIMARY KEY,source_id VARCHAR(64) NOT NULL,canonical_id VARCHAR(64) NOT NULL,previous_target VARCHAR(64) NULL,
      actor_id VARCHAR(64) NOT NULL,evidence_hash CHAR(64) NOT NULL,evidence_reference VARCHAR(191) NOT NULL,reason VARCHAR(1000) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),KEY idx_identity_audit_source(source_id,created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  })().catch(error=>{ ready.delete(pool); throw error; }));
  await ready.get(pool);
}
function validSource(source:string){
  if (!source || source.length>64 || /^(dolibarr_)?\d+$/i.test(source)) throw new IdentityResolutionError(400,'Choose an approved historical app or access-request ID. Current or retired numeric IDs cannot be reassigned here.');
}
async function groupFor(db:Pick<Pool|PoolConnection,'query'>,source:string,locked=false):Promise<{ email:string;group:IdentityGroup }> {
  validSource(source); const lock=locked ? ' FOR UPDATE' : '';
  const [rows]=source.startsWith('access_')
    ? await db.query<any[]>("SELECT id,email FROM lff_access_requests WHERE id=? AND status='approved'"+lock,[source.slice(7)])
    : await db.query<any[]>("SELECT id,email FROM lff_users WHERE id=? AND approval_status='approved'"+lock,[source]);
  const email=String(rows[0]?.email || '').trim().toLowerCase();
  if (!email) throw new IdentityResolutionError(404,'Approved source evidence was not found. No identity was changed.');
  const group=await loadReviewedIdentityGroup(db,email,locked);
  if (!group.canonical.length || !reviewableIdentitySources(group).includes(source)) throw new IdentityResolutionError(409,'This source has no unambiguous evidence namespace or current account candidate. Resolve the underlying account records first.');
  return { email,group };
}
export async function previewIdentityResolution(pool:Pool,source:string) {
  await ensureIdentityResolutionTables(pool); const { email,group }=await groupFor(pool,source);
  const [current]=await pool.query<any[]>('SELECT canonical_id AS canonicalId,decision_id AS decisionId,evidence_hash AS evidenceHash FROM lff_identity_resolutions WHERE source_id=?',[source]);
  const [history]=await pool.query<any[]>('SELECT request_id AS requestId,canonical_id AS canonicalId,actor_id AS actorId,evidence_reference AS evidenceReference,reason,created_at AS createdAt FROM lff_identity_resolution_audit WHERE source_id=? ORDER BY created_at DESC,request_id DESC LIMIT 20',[source]);
  return { sourceId:source,email,evidenceHash:identityEvidenceHash(group),current:current[0] || null,
    candidates:group.canonical.map(row=>({ id:String(row.rowid),email:String(row.email || '') })),history };
}
export type IdentityResolutionInput={ requestId:string;sourceId:string;canonicalId:string;evidenceHash:string;expectedDecisionId:string|null;evidenceReference:string;reason:string;confirmed:true };
export function parseIdentityResolution(value:any):IdentityResolutionInput {
  validSource(typeof value?.sourceId === 'string' ? value.sourceId.trim() : '');
  if (!/^[\w-]{16,64}$/.test(value.requestId || '') || !/^\d{1,20}$/.test(value.canonicalId || '') || !/^[a-f0-9]{64}$/.test(value.evidenceHash || '')
    || !(value.expectedDecisionId === null || (typeof value.expectedDecisionId === 'string' && /^[\w-]{16,64}$/.test(value.expectedDecisionId)))
    || value.confirmed !== true || typeof value.evidenceReference !== 'string' || value.evidenceReference.trim().length<3 || value.evidenceReference.length>191
    || typeof value.reason !== 'string' || value.reason.trim().length<5 || value.reason.length>1000) throw new IdentityResolutionError(400,'Select the verified account, confirm the impact, and provide a reference and reason.');
  return { ...value,sourceId:value.sourceId.trim(),evidenceReference:value.evidenceReference.trim(),reason:value.reason.trim() };
}
export async function commitIdentityResolution(pool:Pool,actorId:string,input:IdentityResolutionInput) {
  await ensureIdentityResolutionTables(pool);
  const initial=await groupFor(pool,input.sourceId);
  const ids=[...new Set(initial.group.canonical.map(row=>String(row.rowid)))].sort();
  const locks=['identity-review:'+createHash('sha256').update(input.sourceId).digest('hex').slice(0,40),
    ...ids.map(id=>'attendance:'+createHash('sha256').update(id).digest('hex').slice(0,48))];
  const conn=await pool.getConnection(),held:string[]=[];
  try {
    for (const name of locks) {
      const [rows]=await conn.query<any[]>('SELECT GET_LOCK(?,5) AS acquired',[name]);
      if (Number(rows[0]?.acquired)!==1) throw new IdentityResolutionError(409,'Account activity is busy. Retry this decision.'); held.push(name);
    }
    await conn.beginTransaction();
    await authorizeIdentityAdministrator(conn,actorId,true);
    const [oldAudit]=await conn.query<any[]>('SELECT * FROM lff_identity_resolution_audit WHERE request_id=?',[input.requestId]);
    if (oldAudit.length) {
      const saved=oldAudit[0];
      if (saved.source_id!==input.sourceId || saved.canonical_id!==input.canonicalId || saved.actor_id!==actorId || saved.evidence_hash!==input.evidenceHash || saved.evidence_reference!==input.evidenceReference || saved.reason!==input.reason) throw new IdentityResolutionError(409,'Decision ID was already used with different details.');
      await conn.commit(); return { canonicalId:saved.canonical_id,replayed:true };
    }
    const current=await groupFor(conn,input.sourceId,true);
    if (identityEvidenceHash(current.group)!==input.evidenceHash || identityEvidenceHash(initial.group)!==input.evidenceHash
      || !ids.includes(input.canonicalId)) throw new IdentityResolutionError(409,'Identity evidence changed. Reload the preview before deciding.');
    const [previous]=await conn.query<any[]>('SELECT * FROM lff_identity_resolutions WHERE source_id=? FOR UPDATE',[input.sourceId]);
    if ((previous[0]?.decision_id || null)!==input.expectedDecisionId) throw new IdentityResolutionError(409,'Another administrator reviewed this identity. Reload the preview.');
    await conn.execute(`INSERT INTO lff_identity_resolution_audit(request_id,source_id,canonical_id,previous_target,actor_id,evidence_hash,evidence_reference,reason)
      VALUES (?,?,?,?,?,?,?,?)`,[input.requestId,input.sourceId,input.canonicalId,previous[0]?.canonical_id || null,actorId,input.evidenceHash,input.evidenceReference,input.reason]);
    await conn.execute(`INSERT INTO lff_identity_resolutions(source_id,canonical_id,email,evidence_hash,decision_id) VALUES (?,?,?,?,?)
      ON DUPLICATE KEY UPDATE canonical_id=VALUES(canonical_id),email=VALUES(email),evidence_hash=VALUES(evidence_hash),decision_id=VALUES(decision_id),updated_at=NOW(3)`,
    [input.sourceId,input.canonicalId,current.email,input.evidenceHash,input.requestId]);
    await conn.commit(); return { canonicalId:input.canonicalId,replayed:false };
  } catch(error){ await conn.rollback(); throw error; }
  finally { for (const name of held.reverse()) { try { await conn.query('SELECT RELEASE_LOCK(?)',[name]); } catch { conn.destroy(); } } conn.release(); }
}
