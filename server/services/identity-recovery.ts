import type { Pool, PoolConnection } from "mysql2/promise";
import { resolveIdentityDecisions, type IdentityDecision, type IdentityGroup } from './identity-resolution-core';
export type RecoveredIdentity = { canonicalId: string; aliases: string[] };
export class IdentityRecoveryError extends Error {
  readonly code = 'IDENTITY_CONFLICT';
}
export const canonicalAccountId = (id: string) => id.trim().replace(/^dolibarr_(\d+)$/i, "$1");
export function numericIdentityAliases(id: string): string[] {
  const canonical = canonicalAccountId(id);
  return /^\d+$/.test(canonical) ? [canonical, "dolibarr_" + canonical] : [canonical];
}
type Queryable = Pick<Pool | PoolConnection, "query">;
function assertNamespaceOwnership(rows: {email?:unknown}[], expectedEmail: string): void {
  if (rows.some(row => String(row.email ?? '').trim().toLowerCase() !== expectedEmail)) {
    throw new IdentityRecoveryError('Account ID namespace conflicts with another account. Administrator review is required.');
  }
}
async function optionalRows(db: Queryable, sql: string, params: string[]): Promise<any[]> {
  try { const [rows] = await db.query<any[]>(sql, params); return rows; }
  catch (error) {
    if ((error as { code?: string }).code === "ER_NO_SUCH_TABLE") return [];
    throw error;
  }
}
async function verifyNamespaceOwnership(db: Queryable, identity: RecoveredIdentity, email: string): Promise<RecoveredIdentity> {
  const { aliases } = identity;
  const users = await optionalRows(db, "SELECT id,email FROM lff_users WHERE id IN (" + aliases.map(() => '?').join(',') + ") AND approval_status='approved'", aliases);
  const requestIds = aliases.filter(alias => alias.startsWith('access_')).map(alias => alias.slice(7));
  const requests = requestIds.length ? await optionalRows(db, "SELECT id,email FROM lff_access_requests WHERE id IN (" + requestIds.map(() => '?').join(',') + ") AND status='approved'", requestIds) : [];
  assertNamespaceOwnership([...users, ...requests], email);
  return identity;
}
/** Include approved cross-email namespace collisions in reviewed evidence. */
export async function loadReviewedIdentityGroup(db:Queryable,email:string,locked=false):Promise<IdentityGroup> {
  const suffix=locked ? ' FOR UPDATE' : '';
  const [canonical]=await db.query<any[]>('SELECT rowid,email FROM nmy5_user WHERE LOWER(TRIM(email))=?'+suffix,[email]);
  const users=await optionalRows(db,"SELECT id,email FROM lff_users WHERE LOWER(TRIM(email))=? AND approval_status='approved'"+suffix,[email]);
  const requests=await optionalRows(db,"SELECT id,email FROM lff_access_requests WHERE LOWER(TRIM(email))=? AND status='approved'"+suffix,[email]);
  const requestIds=users.map(row=>String(row.id)).filter(id=>id.startsWith('access_')).map(id=>id.slice(7));
  const appIds=requests.map(row=>'access_'+String(row.id));
  if(appIds.length) {
    const collisions=await optionalRows(db,"SELECT id,email FROM lff_users WHERE id IN ("+appIds.map(()=>'?').join(',')+") AND approval_status='approved'"+suffix,appIds);
    for(const row of collisions) if(!users.some(user=>String(user.id)===String(row.id))) users.push(row);
  }
  if(requestIds.length) {
    const collisions=await optionalRows(db,"SELECT id,email FROM lff_access_requests WHERE id IN ("+requestIds.map(()=>'?').join(',')+") AND status='approved'"+suffix,requestIds);
    for(const row of collisions) if(!requests.some(request=>String(request.id)===String(row.id))) requests.push(row);
  }
  return { canonical,users,requests };
}
/** Read-only recovery. Never infer ownership from names or email local parts.
 * Missing/ambiguous evidence stays isolated or fails closed; no historical row is rewritten.
 */
export async function recoverAccountIdentity(db: Queryable, inputId: string): Promise<RecoveredIdentity> {
  inputId = inputId.trim();
  const id = canonicalAccountId(inputId);
  if (!id) throw new Error("Account identity is required.");
  let email = "";
  let canonicalId = id;
  let currentNumericAccount = false;
  if (/^\d+$/.test(id)) {
    const [rows] = await db.query<any[]>("SELECT rowid, email FROM nmy5_user WHERE rowid=? LIMIT 1", [id]);
    currentNumericAccount = rows.length > 0;
    email = String(rows[0]?.email || "").trim().toLowerCase();
    if (!currentNumericAccount) {
      const legacy = await optionalRows(db, "SELECT id, email FROM lff_users WHERE id IN (?,?) AND approval_status='approved' LIMIT 2", [id, "dolibarr_" + id]);
      const emails = [...new Set(legacy.map((row) => String(row.email || "").trim().toLowerCase()).filter(Boolean))];
      if (emails.length > 1) throw new IdentityRecoveryError("Ambiguous legacy account identity. Administrator review is required.");
      email = emails[0] || "";
    }
  } else {
    const rows = inputId.startsWith("access_")
      ? await optionalRows(db, "SELECT id, email FROM lff_access_requests WHERE id=? AND status='approved' LIMIT 1", [inputId.slice(7)])
      : await optionalRows(db, "SELECT id, email FROM lff_users WHERE id=? AND approval_status='approved' LIMIT 1", [id]);
    const appFallback = !rows.length && inputId.startsWith('access_')
      ? await optionalRows(db, "SELECT id, email FROM lff_users WHERE id=? AND approval_status='approved' LIMIT 1", [id]) : [];
    email = String((rows[0] || appFallback[0])?.email || "").trim().toLowerCase();
  }
  const prior=await optionalRows(db,'SELECT source_id,canonical_id,evidence_hash,email FROM lff_identity_resolutions WHERE source_id=? OR canonical_id=? OR email=?',[inputId,id,email]);
  if (prior.some(row=>row.email !== email) || (prior.length && !email)) throw new IdentityRecoveryError('Reviewed identity evidence changed. Administrator review is required.');
  if (!email) return verifyNamespaceOwnership(db, { canonicalId, aliases: numericIdentityAliases(id) }, email);
  const [canonical] = await db.query<any[]>("SELECT rowid, email FROM nmy5_user WHERE LOWER(TRIM(email))=? LIMIT 2", [email]);
  if (canonical.length > 1 || prior.length) {
    const group=await loadReviewedIdentityGroup(db,email);
    const decisions=prior;
    let reviewed: RecoveredIdentity | null;
    try {
      reviewed=resolveIdentityDecisions(inputId,group,decisions);
    } catch { throw new IdentityRecoveryError('Reviewed identity evidence changed. Administrator review is required.'); }
    if (reviewed) return verifyNamespaceOwnership(db, reviewed, email);
    throw new IdentityRecoveryError("Ambiguous account identity. Administrator review is required.");
  }
  if (canonical.length) {
    canonicalId = String(canonical[0].rowid);
    if (currentNumericAccount && canonicalId !== id) throw new IdentityRecoveryError("Account identity changed. Administrator review is required.");
  }
  const users = await optionalRows(db, "SELECT id, email FROM lff_users WHERE LOWER(TRIM(email))=? AND approval_status='approved'", [email]);
  const requests = await optionalRows(db, "SELECT id, email FROM lff_access_requests WHERE LOWER(TRIM(email))=? AND status='approved'", [email]);
  if (!canonical.length && !users.length && requests.length > 1) throw new IdentityRecoveryError("Ambiguous approved account requests. Administrator review is required.");
  // Without a canonical account, one approved app account is the stable owner.
  if (!canonical.length) {
    if (users.length > 1) throw new IdentityRecoveryError("Ambiguous legacy account identity. Administrator review is required.");
    if (users.length === 1) canonicalId = canonicalAccountId(String(users[0].id));
  }
  // Numeric app IDs that belong to another current canonical account are never aliases.
  const legacyIds = users.map((row) => String(row.id));
  const numericIds = legacyIds.map(canonicalAccountId).filter((value) => /^\d+$/.test(value) && value !== canonicalId);
  if (numericIds.length) {
    const [occupied] = await db.query<any[]>("SELECT rowid FROM nmy5_user WHERE rowid IN (" + numericIds.map(() => "?").join(",") + ")", numericIds);
    if (occupied.length) throw new IdentityRecoveryError("Legacy account ID conflicts with a current account. Administrator review is required.");
  }
  const aliases = [...new Set([inputId, id, ...numericIdentityAliases(canonicalId),
    ...legacyIds.flatMap(numericIdentityAliases), ...requests.map((row) => "access_" + row.id)])].filter(Boolean);
  // Email-group reads alone cannot see an occupied ID in a different group.
  // Check every emitted alias before exposing history or authorizing a write.
  return verifyNamespaceOwnership(db, { canonicalId, aliases }, email);
}

type IdentityEvidence = { canonical: { rowid: unknown; email?: unknown }[]; users: { id: unknown; email?: unknown }[]; requests: { id: unknown; email?: unknown }[]; decisions?:IdentityDecision[] };
/** Build request-scoped indexes once for roster-sized policy reads. No cross-request cache. */
export function indexIdentityEvidence(evidence: IdentityEvidence): (inputId: string) => RecoveredIdentity {
  const text = (value: unknown) => String(value ?? "").trim();
  const email = (value: unknown) => text(value).toLowerCase();
  const appKey = (value: unknown) => text(value).replace(/^dolibarr_(\d+)$/i, 'dolibarr_$1');
  const canonicalById = new Map(evidence.canonical.map((row) => [text(row.rowid), row]));
  const usersById = new Map(evidence.users.map((row) => [appKey(row.id), row]));
  const requestsById = new Map(evidence.requests.map((row) => [text(row.id), row]));
  const group = <T extends { email?: unknown }>(rows: T[]) => {
    const result = new Map<string, T[]>();
    for (const row of rows) { const key = email(row.email); if (key) result.set(key, [...result.get(key) || [], row]); }
    return result;
  };
  const canonicalByEmail = group(evidence.canonical), usersByEmail = group(evidence.users), requestsByEmail = group(evidence.requests);
  const decisionsByEmail=group(evidence.decisions || []),decisionBySource=new Map((evidence.decisions || []).map(row=>[row.source_id,row]));
  const decisionsByTarget=new Map<string,IdentityDecision[]>();
  for(const row of evidence.decisions || []) decisionsByTarget.set(row.canonical_id,[...decisionsByTarget.get(row.canonical_id) || [],row]);
  const verify = (identity: RecoveredIdentity, expectedEmail: string) => {
    assertNamespaceOwnership(identity.aliases.flatMap(alias => [usersById.get(alias), alias.startsWith('access_') ? requestsById.get(alias.slice(7)) : undefined].filter((row): row is NonNullable<typeof row> => Boolean(row))), expectedEmail);
    return identity;
  };
  return (inputId) => {
    const original = text(inputId), id = canonicalAccountId(original);
    if (!id) throw new Error("Account identity is required.");
    const direct = /^\d+$/.test(id) ? canonicalById.get(id) : undefined;
    let identityEmail = direct ? email(direct.email)
      : original.startsWith("access_") ? email((requestsById.get(original.slice(7)) || usersById.get(id))?.email) : email(usersById.get(id)?.email);
    if (!direct && /^\d+$/.test(id)) {
      const emails = [...new Set([usersById.get(id), usersById.get("dolibarr_" + id)].map((row) => email(row?.email)).filter(Boolean))];
      if (emails.length > 1) throw new Error("Ambiguous legacy account identity. Administrator review is required.");
      identityEmail = emails[0] || "";
    }
    const sourceDecision=decisionBySource.get(original);
    const prior=[...(sourceDecision ? [sourceDecision] : []),...decisionsByTarget.get(id) || []];
    if (prior.some(row=>row.email !== identityEmail) || (prior.length && !identityEmail)) throw new IdentityRecoveryError('Reviewed identity evidence changed. Administrator review is required.');
    if (!identityEmail) return verify({ canonicalId: id, aliases: numericIdentityAliases(id) }, identityEmail);
    const canonical = canonicalByEmail.get(identityEmail) || [];
    const users = usersByEmail.get(identityEmail) || [], requests = requestsByEmail.get(identityEmail) || [];
    if (canonical.length > 1 || decisionsByEmail.has(identityEmail)) {
      const reviewedUsers=new Map(users.map(row=>[text(row.id),row])),reviewedRequests=new Map(requests.map(row=>[text(row.id),row]));
      for(const row of requests) { const collision=usersById.get('access_'+text(row.id)); if(collision) reviewedUsers.set(text(collision.id),collision); }
      for(const row of users) { const source=text(row.id); const collision=source.startsWith('access_') ? requestsById.get(source.slice(7)) : undefined; if(collision) reviewedRequests.set(text(collision.id),collision); }
      const reviewed=resolveIdentityDecisions(original,{ canonical,users:[...reviewedUsers.values()],requests:[...reviewedRequests.values()] },decisionsByEmail.get(identityEmail) || []);
      if (reviewed) return verify(reviewed, identityEmail);
      throw new IdentityRecoveryError('Ambiguous account identity. Administrator review is required.');
    }
    if (!canonical.length && !users.length && requests.length > 1) throw new Error("Ambiguous approved account requests. Administrator review is required.");
    if (!canonical.length && users.length > 1) throw new Error("Ambiguous legacy account identity. Administrator review is required.");
    const canonicalId = canonical.length ? text(canonical[0].rowid) : users.length ? canonicalAccountId(text(users[0].id)) : id;
    if (direct && canonicalId !== id) throw new Error("Account identity changed. Administrator review is required.");
    const legacyIds = users.map((row) => text(row.id));
    if (legacyIds.some((value) => /^\d+$/.test(canonicalAccountId(value)) && canonicalAccountId(value) !== canonicalId && canonicalById.has(canonicalAccountId(value)))) {
      throw new Error("Legacy account ID conflicts with a current account. Administrator review is required.");
    }
    const aliases = [...new Set([original, id, ...numericIdentityAliases(canonicalId), ...legacyIds.flatMap(numericIdentityAliases), ...requests.map((row) => "access_" + text(row.id))])].filter(Boolean);
    return verify({ canonicalId, aliases }, identityEmail);
  };
}

export async function loadIdentityEvidence(db: Queryable): Promise<ReturnType<typeof indexIdentityEvidence>> {
  const [canonical] = await db.query<any[]>("SELECT rowid, email FROM nmy5_user");
  const users = await optionalRows(db, "SELECT id, email FROM lff_users WHERE approval_status='approved'", []);
  const requests = await optionalRows(db, "SELECT id, email FROM lff_access_requests WHERE status='approved'", []);
  const decisions=await optionalRows(db,'SELECT source_id,canonical_id,evidence_hash,email FROM lff_identity_resolutions',[]);
  return indexIdentityEvidence({ canonical, users, requests,decisions });
}
