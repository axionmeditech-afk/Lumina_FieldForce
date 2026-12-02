import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { AttendanceRecord } from '../../lib/types';
import { IdentityRecoveryError, recoverAccountIdentity } from './identity-recovery';

export type DeliveryResult = { status: 'delivered' | 'pending' | 'uncertain' | 'rejected'; reason?: string };
export type PayrollConfig = { enabled?: boolean; endpoint?: string | null; apiKey?: string | null };
const prepared = new WeakMap<Pool, Promise<void>>();

/** Identity recovery must succeed before selecting any account's credentials. */
export async function resolveAttendanceDeliveryConfig(record: AttendanceRecord, deps: {
  identity: (id: string) => Promise<{ canonicalId: string }>;
  configForUser: (id: string) => Promise<PayrollConfig | null | undefined>;
  fallback: PayrollConfig;
  expectedOwner?: string;
}): Promise<PayrollConfig> {
  const identity = await deps.identity(record.userId);
  if (deps.expectedOwner && identity.canonicalId !== deps.expectedOwner) throw new IdentityRecoveryError('Queued payroll owner conflicts with current identity.');
  const configured = await deps.configForUser(identity.canonicalId)
    || (identity.canonicalId !== record.userId ? await deps.configForUser(record.userId) : null);
  return configured || deps.fallback;
}

export async function ensureAttendanceDeliveryTable(pool: Pool): Promise<void> {
  if (prepared.has(pool)) return prepared.get(pool)!;
  const ready = pool.execute(`CREATE TABLE IF NOT EXISTS lff_attendance_delivery (
    attendance_id VARCHAR(64) PRIMARY KEY, company_id VARCHAR(64) NULL, user_id VARCHAR(64) NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0,
    claim_token VARCHAR(64) NULL, lease_until DATETIME(3) NULL,
    next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    last_error VARCHAR(191) NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    delivered_at DATETIME(3) NULL, KEY idx_delivery_due(status,next_attempt_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).then(() => undefined).catch(error => { prepared.delete(pool); throw error; });
  prepared.set(pool,ready);
  return ready;
}

export async function commitAttendanceReview(conn: PoolConnection, existing: AttendanceRecord,
  status: 'approved' | 'rejected', reviewerId: string, reviewerName: string, comment: string | null): Promise<boolean> {
  await conn.beginTransaction();
  try {
    const [result] = await conn.execute<any>(`UPDATE lff_attendance SET approval_status=?,approval_reviewed_by_id=?,approval_reviewed_by_name=?,
      approval_reviewed_at=NOW(),approval_comment=?,requires_review=CASE WHEN ?='approved' THEN 0 ELSE requires_review END
      WHERE id=? AND approval_status='pending'`,[status,reviewerId,reviewerName,comment,status,existing.id]);
    if (result.affectedRows !== 1) { await conn.rollback(); return false; }
    await enqueueAttendanceDelivery(conn,{ ...existing,approvalStatus:status,requiresReview:status === 'approved' ? false : existing.requiresReview });
    await conn.commit(); return true;
  } catch (error) { await conn.rollback(); throw error; }
}

export function attendanceEligibleForDelivery(record: AttendanceRecord): boolean {
  return record.approvalStatus === 'approved' && !record.requiresReview;
}

/** Caller must hold the same transaction as the attendance write/review. */
export async function enqueueAttendanceDelivery(conn: PoolConnection, record: AttendanceRecord): Promise<void> {
  if (!attendanceEligibleForDelivery(record)) return;
  const { canonicalId } = await recoverAccountIdentity(conn,record.userId);
  await conn.execute(`INSERT INTO lff_attendance_delivery(attendance_id,company_id,user_id)
    VALUES (?,?,?) ON DUPLICATE KEY UPDATE attendance_id=lff_attendance_delivery.attendance_id`,
  [record.id,record.companyId || null,canonicalId]);
}

/** One bounded attempt. Unknown outcomes are never silently replayed. */
export async function sendAttendanceDelivery(record: AttendanceRecord, config: PayrollConfig, send: typeof fetch = fetch): Promise<DeliveryResult> {
  if (!attendanceEligibleForDelivery(record)) return { status:'rejected',reason:'attendance_not_approved' };
  if (config.enabled === false || !config.endpoint || !config.apiKey) return { status:'pending',reason:'integration_not_configured_or_disabled' };
  let endpoint: URL;
  try { endpoint = new URL(config.endpoint); } catch { return { status:'pending',reason:'integration_endpoint_invalid' }; }
  if (!['https:','http:'].includes(endpoint.protocol)) return { status:'pending',reason:'integration_endpoint_invalid' };
  try {
    const response = await send(endpoint, {
      method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{ 'Content-Type':'application/json','X-Dolibarr-API-Key':config.apiKey,'Idempotency-Key':`attendance:${record.id}` },
      body:JSON.stringify({ attendance_id:record.id,user_id:record.userId,user_name:record.userName,
        check_time:record.actionSource === 'shift_cutoff' ? record.timestamp : record.timestampServer ?? record.timestamp,
        geofence_id:record.geofenceId ?? null,geofence_name:record.geofenceName ?? null,
        latitude:record.location?.lat ?? null,longitude:record.location?.lng ?? null,
        action:record.type,note:record.notes ?? '',inside_geofence:record.isInsideGeofence ?? false }),
    });
    // A 2xx is transport acknowledgement, not independent payroll verification.
    if (response.ok) return { status:'delivered' };
    return { status:'uncertain',reason:`remote_http_${response.status}_requires_reconciliation` };
  } catch { return { status:'uncertain',reason:'remote_outcome_unknown_requires_reconciliation' }; }
}

export async function drainAttendanceDelivery(pool: Pool, deps: {
  read: (id: string) => Promise<AttendanceRecord | null>;
  config: (record: AttendanceRecord, expectedOwner: string) => Promise<PayrollConfig>;
  send?: typeof fetch;
}): Promise<void> {
  // A crashed worker may already have transmitted. Expiry is not permission to resend.
  await pool.execute("UPDATE lff_attendance_delivery SET status='uncertain',last_error='worker_interrupted_requires_reconciliation',claim_token=NULL WHERE status='sending' AND lease_until < NOW(3)");
  const [jobs] = await pool.query<any[]>(`SELECT d.attendance_id,d.user_id FROM lff_attendance_delivery d
    JOIN lff_attendance a ON a.id=d.attendance_id
    WHERE d.status='pending' AND d.next_attempt_at<=NOW(3)
      AND NOT EXISTS (SELECT 1 FROM lff_attendance_delivery prior JOIN lff_attendance p ON p.id=prior.attendance_id
        WHERE prior.user_id=d.user_id AND prior.status<>'delivered'
          AND (p.timestamp<a.timestamp OR (p.timestamp=a.timestamp AND CONCAT(p.type,p.id)<CONCAT(a.type,a.id))))
    ORDER BY a.timestamp,a.type,a.id LIMIT 25`);
  for (const job of jobs) {
    const token = randomUUID();
    const [claim] = await pool.execute<any>(`UPDATE lff_attendance_delivery SET status='sending',claim_token=?,lease_until=DATE_ADD(NOW(3),INTERVAL 2 MINUTE),attempts=attempts+1
      WHERE attendance_id=? AND status='pending' AND next_attempt_at<=NOW(3)`,[token,job.attendance_id]);
    if (claim.affectedRows !== 1) continue;
    let result: DeliveryResult;
    try {
      const record = await deps.read(String(job.attendance_id));
      if (!record || !attendanceEligibleForDelivery(record)) result = { status:'rejected',reason:'attendance_missing_or_unapproved' };
      else {
        let config: PayrollConfig;
        try { config = await deps.config(record,String(job.user_id)); }
        catch (error) {
          await pool.execute("UPDATE lff_attendance_delivery SET status='pending',claim_token=NULL,next_attempt_at=DATE_ADD(NOW(3),INTERVAL 5 MINUTE),last_error=? WHERE attendance_id=? AND claim_token=?",[error instanceof IdentityRecoveryError ? 'account_identity_conflict_requires_review' : 'configuration_unavailable',job.attendance_id,token]);
          continue;
        }
        const [owned] = await pool.execute<any>(`UPDATE lff_attendance_delivery SET lease_until=DATE_ADD(NOW(3),INTERVAL 2 MINUTE)
          WHERE attendance_id=? AND claim_token=? AND status='sending' AND lease_until>NOW(3)`,[job.attendance_id,token]);
        if (owned.affectedRows !== 1) continue;
        result = await sendAttendanceDelivery(record,config,deps.send);
      }
      await pool.execute(`UPDATE lff_attendance_delivery SET status=?,last_error=?,claim_token=NULL,lease_until=NULL,
        next_attempt_at=DATE_ADD(NOW(3),INTERVAL 5 MINUTE),delivered_at=IF(?='delivered',NOW(3),delivered_at)
        WHERE attendance_id=? AND claim_token=?`,[result.status,result.reason || null,result.status,job.attendance_id,token]);
    } catch {
      // Keep the durable claim. Recovery marks it uncertain, never duplicate-sends.
    }
  }
}

export function startAttendanceDeliveryWorker(pool: Pool, deps: Parameters<typeof drainAttendanceDelivery>[1]): () => void {
  let running = false, stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try { await drainAttendanceDelivery(pool,deps); }
    catch { console.warn('[attendance-delivery] queue unavailable; retained for retry'); }
    finally { running = false; }
  };
  void tick();
  const timer = setInterval(() => void tick(),30000);
  return () => { stopped = true; clearInterval(timer); };
}
