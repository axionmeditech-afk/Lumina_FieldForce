import type { Pool, PoolConnection } from 'mysql2/promise';
import { recoverAccountIdentity } from './identity-recovery';

export class ReconciliationError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export type ReconciliationDecision = {
  requestId: string; expectedAttempts: number; action: 'confirm_received' | 'retry_not_received';
  evidenceReference: string; reason: string; confirmed: true;
};
export function parseReconciliationDecision(value: any): ReconciliationDecision {
  if (!value || !/^[a-zA-Z0-9_-]{16,64}$/.test(value.requestId || '')
    || !Number.isSafeInteger(value.expectedAttempts) || value.expectedAttempts < 1
    || !['confirm_received','retry_not_received'].includes(value.action) || value.confirmed !== true
    || typeof value.evidenceReference !== 'string' || value.evidenceReference.trim().length < 3 || value.evidenceReference.length > 191
    || typeof value.reason !== 'string' || value.reason.trim().length < 5 || value.reason.length > 1000) {
    throw new ReconciliationError(400,'Confirm the remote result and enter an evidence reference and reason.');
  }
  return { requestId:value.requestId,expectedAttempts:value.expectedAttempts,action:value.action,
    evidenceReference:value.evidenceReference.trim(),reason:value.reason.trim(),confirmed:true };
}
const ready = new WeakMap<Pool,Promise<void>>();
export async function ensureAttendanceReconciliationTable(pool: Pool): Promise<void> {
  if (!ready.has(pool)) {
    ready.set(pool,pool.execute(`CREATE TABLE IF NOT EXISTS lff_attendance_delivery_audit (
      request_id VARCHAR(64) PRIMARY KEY,attendance_id VARCHAR(64) NOT NULL,actor_id VARCHAR(64) NOT NULL,
      action VARCHAR(32) NOT NULL,expected_attempts INT NOT NULL,before_status VARCHAR(24) NOT NULL,
      after_status VARCHAR(24) NOT NULL,evidence_reference VARCHAR(191) NOT NULL,reason VARCHAR(1000) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY idx_delivery_audit_record(attendance_id,created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).then(()=>undefined).catch(error=>{ ready.delete(pool); throw error; }));
  }
  await ready.get(pool);
}

/** Current durable HR access is locked through the decision; cached auth scope is insufficient. */
export async function authorizeDeliveryWorkspace(conn: PoolConnection, actor: { id: string; role: string }, companyId: string | null): Promise<string> {
  if (!['admin','hr'].includes(actor.role)) throw new ReconciliationError(403,'HR access is required.');
  const identity = await recoverAccountIdentity(conn,actor.id);
  if (actor.role === 'admin') return identity.canonicalId;
  const [rows] = await conn.query<any[]>('SELECT company_ids_json FROM lff_user_workspace_access WHERE user_id=? LOCK IN SHARE MODE',[identity.canonicalId]);
  let companies: unknown = [];
  try { companies = JSON.parse(rows[0]?.company_ids_json || '[]'); } catch { /* deny corrupt or missing scope */ }
  if (!companyId || !Array.isArray(companies) || !companies.includes(companyId)) throw new ReconciliationError(403,'Workspace access denied.');
  return identity.canonicalId;
}

/** Caller has prepared tables and holds the canonical attendance lock. No remote call occurs here. */
export async function reconcileAttendanceDelivery(conn: PoolConnection, attendanceId: string,
  actor: { id: string; role: string }, decision: ReconciliationDecision): Promise<{ status: string; replayed: boolean; requestId: string }> {
  await conn.beginTransaction();
  try {
    const [jobs] = await conn.query<any[]>('SELECT * FROM lff_attendance_delivery WHERE attendance_id=? FOR UPDATE',[attendanceId]);
    const job = jobs[0];
    if (!job) throw new ReconciliationError(404,'Delivery record not found.');
    const actorId = await authorizeDeliveryWorkspace(conn,actor,job.company_id);
    const [previous] = await conn.query<any[]>('SELECT * FROM lff_attendance_delivery_audit WHERE request_id=?',[decision.requestId]);
    if (previous.length) {
      const saved = previous[0];
      if (saved.attendance_id !== attendanceId || saved.actor_id !== actorId || saved.action !== decision.action
        || saved.expected_attempts !== decision.expectedAttempts || saved.evidence_reference !== decision.evidenceReference || saved.reason !== decision.reason) {
        throw new ReconciliationError(409,'This decision ID was used for a different request. Reload before reviewing.');
      }
      await conn.commit(); return { status:saved.after_status,replayed:true,requestId:decision.requestId };
    }
    if (job.status !== 'uncertain' || Number(job.attempts) !== decision.expectedAttempts) {
      throw new ReconciliationError(409,'Delivery changed. Refresh its status before reviewing.');
    }
    const [records] = await conn.query<any[]>('SELECT user_id,company_id,approval_status,requires_review FROM lff_attendance WHERE id=? FOR UPDATE',[attendanceId]);
    const record = records[0];
    if (!record || record.approval_status !== 'approved' || Number(record.requires_review || 0) !== 0 || record.company_id !== job.company_id) {
      throw new ReconciliationError(409,'Attendance is missing, changed or awaiting approval.');
    }
    const owner = await recoverAccountIdentity(conn,String(record.user_id));
    if (owner.canonicalId !== job.user_id) throw new ReconciliationError(409,'Account ownership changed. Resolve the identity conflict before retrying.');
    const next = decision.action === 'confirm_received' ? 'delivered' : 'pending';
    await conn.execute(`INSERT INTO lff_attendance_delivery_audit
      (request_id,attendance_id,actor_id,action,expected_attempts,before_status,after_status,evidence_reference,reason)
      VALUES (?,?,?,?,?,?,?,?,?)`,[decision.requestId,attendanceId,actorId,decision.action,decision.expectedAttempts,job.status,next,decision.evidenceReference,decision.reason]);
    await conn.execute(`UPDATE lff_attendance_delivery SET status=?,claim_token=NULL,lease_until=NULL,last_error=NULL,
      next_attempt_at=NOW(3),delivered_at=IF(?='delivered',NOW(3),NULL) WHERE attendance_id=?`,[next,next,attendanceId]);
    await conn.commit(); return { status:next,replayed:false,requestId:decision.requestId };
  } catch (error) { await conn.rollback(); throw error; }
}
