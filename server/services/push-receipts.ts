import { randomUUID } from 'node:crypto';
import type { Pool,PoolConnection } from 'mysql2/promise';
export type PushRegistration={ push_token:string;user_id:string;device_id:string;last_seen_at:Date|string };
const ready=new WeakMap<Pool,Promise<void>>();
const knownErrors=new Set(['DeviceNotRegistered','MessageTooBig','MessageRateExceeded','MismatchSenderId','InvalidCredentials']);
const safeError=(value:unknown)=>knownErrors.has(String(value)) ? String(value) : 'provider_error';
export async function ensurePushReceiptTable(pool:Pool):Promise<void> {
  if (!ready.has(pool)) ready.set(pool,pool.execute(`CREATE TABLE IF NOT EXISTS lff_push_receipts (
    ticket_id VARCHAR(191) PRIMARY KEY,push_token VARCHAR(255) NOT NULL,user_id VARCHAR(64) NULL,device_id VARCHAR(191) NULL,
    device_seen_at DATETIME(3) NULL,status VARCHAR(32) NOT NULL,error_code VARCHAR(64) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),next_check_at DATETIME(3) NOT NULL,
    attempts INT NOT NULL DEFAULT 0,claim_token VARCHAR(64) NULL,lease_until DATETIME(3) NULL,checked_at DATETIME(3) NULL,
    KEY idx_push_receipt_due(status,next_check_at),KEY idx_push_receipt_created(created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).then(()=>undefined).catch(error=>{ ready.delete(pool); throw error; }));
  await ready.get(pool);
}
/** Registration snapshot must be captured BEFORE transmission. */
export async function retirePushRegistration(db:Pick<Pool|PoolConnection,'execute'>,registration:PushRegistration):Promise<void> {
  if (!registration.user_id || !registration.device_id || !registration.last_seen_at) return;
  await db.execute(`UPDATE lff_push_devices SET active=0,updated_at=NOW(3)
    WHERE push_token=? AND user_id=? AND device_id=? AND last_seen_at=?`,
  [registration.push_token,registration.user_id,registration.device_id,registration.last_seen_at]);
}
export async function recordPushTickets(pool:Pool,tokens:string[],registrations:PushRegistration[],tickets:any[]):Promise<void> {
  await ensurePushReceiptTable(pool);
  for (let index=0;index<tokens.length;index++) {
    const ticket=tickets[index],registration=registrations.find(row=>row.push_token===tokens[index]);
    const accepted=ticket?.status==='ok',validId=accepted && typeof ticket.id==='string' && ticket.id.length>0 && ticket.id.length<=191;
    const status=validId ? 'pending' : accepted ? 'unconfirmed' : 'ticket_rejected';
    const error=accepted ? (validId ? null : 'ticket_id_missing') : safeError(ticket?.details?.error);
    await pool.execute(`INSERT INTO lff_push_receipts(ticket_id,push_token,user_id,device_id,device_seen_at,status,error_code,next_check_at)
      VALUES (?,?,?,?,?,?,?,DATE_ADD(NOW(3),INTERVAL 15 MINUTE)) ON DUPLICATE KEY UPDATE ticket_id=lff_push_receipts.ticket_id`,
    [validId ? ticket.id : 'local:'+randomUUID(),tokens[index],registration?.user_id || null,registration?.device_id || null,registration?.last_seen_at || null,status,error]);
    if (error==='DeviceNotRegistered' && registration) await retirePushRegistration(pool,registration);
  }
}
export async function pollPushReceipts(pool:Pool,send:typeof fetch=fetch):Promise<void> {
  await pool.execute("UPDATE lff_push_receipts SET status='unconfirmed',error_code='receipt_not_available',claim_token=NULL,lease_until=NULL WHERE status IN ('pending','checking') AND created_at<DATE_SUB(NOW(3),INTERVAL 24 HOUR)");
  await pool.execute("UPDATE lff_push_receipts SET status='pending',claim_token=NULL WHERE status='checking' AND lease_until<NOW(3)");
  const [rows]=await pool.query<any[]>("SELECT * FROM lff_push_receipts WHERE status='pending' AND next_check_at<=NOW(3) ORDER BY next_check_at,ticket_id LIMIT 100");
  if (!rows.length) return;
  const token=randomUUID(),claimed:any[]=[];
  for (const row of rows) {
    const [result]=await pool.execute<any>("UPDATE lff_push_receipts SET status='checking',claim_token=?,lease_until=DATE_ADD(NOW(3),INTERVAL 2 MINUTE),attempts=attempts+1 WHERE ticket_id=? AND status='pending' AND next_check_at<=NOW(3)",[token,row.ticket_id]);
    if (result.affectedRows===1) claimed.push(row);
  }
  if (!claimed.length) return;
  let receipts:Record<string,any>={};
  try {
    const response=await send('https://exp.host/--/api/v2/push/getReceipts',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{ 'Content-Type':'application/json',
        ...(process.env.EXPO_ACCESS_TOKEN?.trim() ? { Authorization:`Bearer ${process.env.EXPO_ACCESS_TOKEN.trim()}` } : {}) },
      body:JSON.stringify({ ids:claimed.map(row=>row.ticket_id) }),
    });
    if (response.ok) { const body=await response.json(); if (body?.data && typeof body.data==='object' && !Array.isArray(body.data)) receipts=body.data; }
  } catch { /* Retry receipt lookup only, never replay the notification. */ }
  for (const row of claimed) {
    const receipt=receipts[row.ticket_id];
    const status=receipt?.status==='ok' ? 'provider_accepted' : receipt?.status==='error' ? 'provider_rejected' : 'pending';
    const error=status==='provider_rejected' ? safeError(receipt?.details?.error) : null;
    const conn=await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [saved]=await conn.execute<any>(`UPDATE lff_push_receipts SET status=?,error_code=?,claim_token=NULL,lease_until=NULL,checked_at=NOW(3),
        next_check_at=DATE_ADD(NOW(3),INTERVAL ? SECOND) WHERE ticket_id=? AND claim_token=? AND status='checking'`,
      [status,error,Math.min(3600,300*2**Math.min(Number(row.attempts),4)),row.ticket_id,token]);
      if (saved.affectedRows===1 && error==='DeviceNotRegistered') await retirePushRegistration(conn,{ ...row,last_seen_at:row.device_seen_at });
      await conn.commit();
    } catch(error){ await conn.rollback(); throw error; }
    finally { conn.release(); }
  }
}
export function startPushReceiptWorker(pool:Pool):()=>void {
  let busy=false,stopped=false;
  const tick=async()=>{ if(busy || stopped) return; busy=true; try { await pollPushReceipts(pool); } catch { console.warn('[push-receipts] receipt checks unavailable; retained for retry'); } finally { busy=false; } };
  void tick(); const timer=setInterval(()=>void tick(),60000);
  return ()=>{ stopped=true; clearInterval(timer); };
}
