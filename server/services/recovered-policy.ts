import type { Pool } from "mysql2/promise";
import { recoverAccountIdentity, loadIdentityEvidence, type RecoveredIdentity } from "./identity-recovery";
type PolicyRow = { user_id: string; enabled: unknown; updated_at?: unknown };
export type PolicyTable = "lff_tracking_policy" | "lff_auto_checkout_policy";

/** Current account decisions take precedence; otherwise retain the latest
 * verified historical admin decision. Conflicting undated rows need review.
 */
export function chooseRecoveredPolicy(identity: RecoveredIdentity, rows: PolicyRow[]): boolean | null {
  const candidates = rows.filter((row) => identity.aliases.includes(row.user_id));
  const canonical = candidates.find((row) => row.user_id === identity.canonicalId);
  if (canonical) return Number(canonical.enabled) === 1;
  if (!candidates.length) return null;
  const times = candidates.map((row) => row.updated_at instanceof Date ? row.updated_at.getTime() : Date.parse(String(row.updated_at || "")));
  const known = times.every(Number.isFinite);
  const latestAt = known ? Math.max(...times) : null;
  const newest = known ? candidates.filter((_row, index) => times[index] === latestAt) : candidates;
  const decisions = new Set(newest.map((row) => Number(row.enabled) === 1));
  if (decisions.size !== 1) throw new Error("Historical admin policies conflict. Review and save Account & Access.");
  return [...decisions][0];
}

export async function readRecoveredPolicy(pool: Pool, table: PolicyTable, userId: string, useExecute = false): Promise<boolean> {
  const identity = await recoverAccountIdentity(pool, userId);
  const read = async (id: string) => {
    const sql = "SELECT enabled, updated_at FROM " + table + " WHERE user_id=? LIMIT 1";
    const [rows] = useExecute ? await pool.execute<any[]>(sql, [id]) : await pool.query<any[]>(sql, [id]);
    return rows.map((row) => ({ ...row, user_id: id }));
  };
  const canonical = await read(identity.canonicalId);
  if (canonical.length) return Number(canonical[0].enabled) === 1;
  const rows: PolicyRow[] = [];
  for (const alias of identity.aliases) {
    if (alias !== identity.canonicalId) rows.push(...await read(alias));
  }
  return chooseRecoveredPolicy(identity, rows) ?? true;
}

export async function projectRecoveredPolicies(pool: Pool, rows: PolicyRow[]): Promise<Record<string, boolean>> {
  if (!rows.length) return {};
  const resolve = await loadIdentityEvidence(pool);
  const identities = new Map<string, RecoveredIdentity>();
  const policies: Record<string, boolean> = {};
  const rowsById = new Map(rows.map((row) => [row.user_id, row]));
  const completed = new Set<string>();
  for (const row of rows) {
    let identity = identities.get(row.user_id);
    if (!identity) {
      identity = resolve(row.user_id);
      for (const alias of identity.aliases) identities.set(alias, identity);
    }
    if (completed.has(identity.canonicalId)) continue;
    const relevantRows = identity.aliases.flatMap((alias) => rowsById.has(alias) ? [rowsById.get(alias)!] : []);
    const enabled = chooseRecoveredPolicy(identity, relevantRows);
    completed.add(identity.canonicalId);
    if (enabled !== null) for (const alias of identity.aliases) policies[alias] = enabled;
  }
  return policies;
}
