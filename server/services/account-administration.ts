import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { recoverAccountIdentity, IdentityRecoveryError, type RecoveredIdentity } from './identity-recovery';
import { authorizeIdentityAdministrator, IdentityResolutionError } from './identity-resolution';
import { ensureAccountControlTables } from './account-controls';
import { ensureAttendanceAuditColumns } from './attendance-schema';
import { ensureTrackingPolicyTable } from './tracking-policy';
import { ensureAutoCheckoutPolicyTable } from './auto-checkout-policy';

export class AccountActionError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export type AccountAction = { action: 'deactivate' | 'reset_session'; targetId: string; actorId: string;
  requestId?: string; email?: string; login?: string };
export async function prepareAccountAction(pool: Pool, action: AccountAction['action']) {
  await ensureAccountControlTables(pool);
  if (action === 'deactivate') {
    await ensureAttendanceAuditColumns(pool);
    await ensureTrackingPolicyTable(pool);
    await ensureAutoCheckoutPolicyTable(pool);
  }
}

async function optionalExecute(conn: PoolConnection, sql: string, params: any[]) {
  try { await conn.execute(sql, params); }
  catch (error) { if ((error as { code?: string }).code !== 'ER_NO_SUCH_TABLE') throw error; }
}
async function selectedAccount(conn: PoolConnection, identity: RecoveredIdentity, input: AccountAction) {
  const numeric = /^\d+$/.test(identity.canonicalId);
  const [rows] = numeric
    ? await conn.query<any[]>('SELECT rowid AS id,email,login,admin FROM nmy5_user WHERE rowid=? FOR UPDATE', [identity.canonicalId])
    : await conn.query<any[]>("SELECT id,email,role FROM lff_users WHERE id=? AND approval_status='approved' FOR UPDATE", [identity.canonicalId]);
  let account = rows[0];
  if (!account && identity.canonicalId.startsWith('access_')) {
    const [requests] = await conn.query<any[]>("SELECT id,email,approved_role AS role FROM lff_access_requests WHERE id=? AND status='approved' FOR UPDATE", [identity.canonicalId.slice(7)]);
    if (requests[0]) account = { ...requests[0], id: identity.canonicalId };
  }
  if (!account) throw new AccountActionError(404, 'Account no longer exists. Refresh Account & Access.');
  const key = (value: unknown) => String(value || '').trim().toLowerCase();
  if ((input.email && key(input.email) !== key(account.email)) || (input.login && account.login && key(input.login) !== key(account.login))) {
    throw new AccountActionError(409, 'Account details changed. Refresh Account & Access before retrying.');
  }
  if (input.action === 'deactivate' && (Number(account.admin) === 1 || account.role === 'admin')) {
    throw new AccountActionError(400, 'Administrator accounts cannot be deactivated here.');
  }
  return account;
}

/** Caller holds the canonical attendance lock on this connection. All mandatory writes share one transaction. */
export async function commitAccountAction(conn: PoolConnection, input: AccountAction) {
  if (!input.targetId || input.targetId.length > 64 || input.targetId.includes('@')) throw new AccountActionError(400, 'Select an account ID. Email-only actions are not supported.');
  const requestId = input.requestId || randomUUID();
  if (!/^[\w-]{16,64}$/.test(requestId)) throw new AccountActionError(400, 'Invalid action request ID.');
  await conn.beginTransaction();
  try {
    await authorizeIdentityAdministrator(conn, input.actorId, true);
    const identity = await recoverAccountIdentity(conn, input.targetId);
    const actor = await recoverAccountIdentity(conn, input.actorId);
    if (actor.canonicalId === identity.canonicalId) throw new AccountActionError(400, 'You cannot deactivate or reset your own administrator account.');
    const account = await selectedAccount(conn, identity, input);
    const [prior] = await conn.query<any[]>('SELECT * FROM lff_account_action_audit WHERE request_id=?', [requestId]);
    if (prior[0]) {
      if (prior[0].target_id !== identity.canonicalId || prior[0].actor_id !== input.actorId || prior[0].action !== input.action) throw new AccountActionError(409, 'Action ID has already been used for a different operation.');
      await conn.commit();
      return { id: identity.canonicalId, email: account.email, requestId, replayed: true };
    }
    const ids = identity.aliases, placeholders = ids.map(() => '?').join(',');
    const closeIds: string[] = [];
    await conn.execute(`UPDATE lff_auth_sessions SET is_active=0,last_logout_at=NOW(),updated_at=NOW() WHERE user_id IN (${placeholders})`, ids);
    await optionalExecute(conn, `UPDATE lff_push_devices SET active=0,updated_at=NOW(3) WHERE user_id IN (${placeholders})`, ids);
    if (input.action === 'deactivate') {
      for (const id of ids) await conn.execute(`INSERT INTO lff_account_controls(user_id,canonical_id,deactivated_at,actor_id)
        VALUES (?,?,NOW(3),?) ON DUPLICATE KEY UPDATE user_id=VALUES(user_id)`, [id, identity.canonicalId, input.actorId]);
      if (/^\d+$/.test(identity.canonicalId)) await conn.execute('UPDATE nmy5_user SET statut=0 WHERE rowid=?', [identity.canonicalId]);
      // Keep approved source rows: deleting/rejecting them would destroy reviewed historical ownership.
      await optionalExecute(conn, `UPDATE lff_user_workspace_access SET company_ids_json='[]',updated_at=NOW() WHERE user_id IN (${placeholders})`, ids);
      for (const table of ['lff_tracking_policy', 'lff_auto_checkout_policy']) {
        await conn.execute(`UPDATE ${table} SET enabled=0,updated_by=?,updated_at=NOW(3) WHERE user_id IN (${placeholders})`, [input.actorId, ...ids]);
        await conn.execute(`INSERT INTO ${table}(user_id,enabled,updated_by) VALUES (?,0,?)
          ON DUPLICATE KEY UPDATE enabled=0,updated_by=VALUES(updated_by),updated_at=NOW(3)`, [identity.canonicalId, input.actorId]);
      }
      const [open] = await conn.query<any[]>(`SELECT a.* FROM lff_attendance a WHERE a.user_id IN (${placeholders}) AND a.type='checkin'
        AND NOT EXISTS (SELECT 1 FROM lff_attendance later WHERE later.user_id IN (${placeholders})
          AND (later.company_id <=> a.company_id OR later.company_id IS NULL) AND later.type='checkout' AND later.timestamp>=a.timestamp)
        ORDER BY a.timestamp DESC,a.id DESC FOR UPDATE`, [...ids, ...ids]);
      const closedWorkspaces = new Set<string>();
      for (const active of open) {
        const workspace = String(active.company_id || '');
        if (closedWorkspaces.has(workspace)) continue;
        closedWorkspaces.add(workspace);
        const closeId = randomUUID(); closeIds.push(closeId);
        await conn.execute(`INSERT INTO lff_attendance(id,user_id,user_name,company_id,type,timestamp,timestamp_server,
          source,notes,approval_status,action_source,event_status,requires_review,close_reason)
          VALUES (?,?,?,?,'checkout',NOW(),NOW(),'synced',?,'pending','account_deactivation','auto_closed_needs_review',1,?)`,
        [closeId, active.user_id, active.user_name, active.company_id, `System close on account deactivation. Audit: ${requestId}`, 'Account deactivated by administrator; worked hours require review']);
      }
      // JSON membership uses only verified aliases; shared emails and display names are not identifiers.
      const [zones] = await conn.query<any[]>('SELECT id,assigned_employee_ids_json FROM lff_geofences FOR UPDATE')
        .catch((error: unknown): [any[]] => {
          if ((error as { code?: string }).code === 'ER_NO_SUCH_TABLE') return [[]];
          throw error;
        });
      for (const zone of zones) {
        const raw = typeof zone.assigned_employee_ids_json === 'string' ? JSON.parse(zone.assigned_employee_ids_json) : zone.assigned_employee_ids_json;
        if (!Array.isArray(raw)) throw new Error('Office access data is invalid. No account changes were saved.');
        const next = raw.filter((id: unknown) => !ids.includes(String(id)));
        if (next.length !== raw.length) await conn.execute('UPDATE lff_geofences SET assigned_employee_ids_json=?,updated_at=NOW() WHERE id=?', [JSON.stringify(next), zone.id]);
      }
    }
    await conn.execute('INSERT INTO lff_account_action_audit(request_id,action,target_id,actor_id,details_json) VALUES (?,?,?,?,?)',
      [requestId, input.action, identity.canonicalId, input.actorId, JSON.stringify({ aliases: ids, attendanceCloseIds: closeIds })]);
    await conn.commit();
    return { id: identity.canonicalId, email: account.email, requestId, replayed: false };
  } catch (error) {
    await conn.rollback();
    if (error instanceof IdentityRecoveryError) throw new AccountActionError(409, error.message);
    if (error instanceof IdentityResolutionError) throw new AccountActionError(error.status, error.message);
    throw error;
  }
}
