import { createHash } from 'node:crypto';
export type IdentityGroup = { canonical:{ rowid:unknown;email?:unknown }[];users:{ id:unknown;email?:unknown }[];requests:{ id:unknown;email?:unknown }[] };
export type IdentityDecision = { source_id:string;canonical_id:string;evidence_hash:string;decision_id?:string;email?:string };
const clean=(value:unknown)=>String(value ?? '').trim();
const mail=(value:unknown)=>clean(value).toLowerCase();
export function identityEvidenceHash(group:IdentityGroup):string {
  const rows=[...group.canonical.map(row=>['account',clean(row.rowid),mail(row.email)]),
    ...group.users.map(row=>['app',clean(row.id),mail(row.email)]),...group.requests.map(row=>['request',clean(row.id),mail(row.email)])];
  return createHash('sha256').update(JSON.stringify(rows.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))))).digest('hex');
}
export function reviewableIdentitySources(group:IdentityGroup):string[] {
  const sources=[...group.users.map(row=>clean(row.id)),...group.requests.map(row=>'access_'+clean(row.id))];
  return sources.filter(id=>id && !/^(dolibarr_)?\d+$/i.test(id) && sources.filter(value=>value === id).length === 1);
}
/** Reviewed aliases only; direct current accounts never acquire every same-email alias. */
export function resolveIdentityDecisions(inputId:string,group:IdentityGroup,decisions:IdentityDecision[]):{ canonicalId:string;aliases:string[] } | null {
  const input=inputId.trim(),id=input.replace(/^dolibarr_(\d+)$/i,'$1');
  const hash=identityEvidenceHash(group),sources=new Set(reviewableIdentitySources(group));
  const targets=new Set(group.canonical.map(row=>clean(row.rowid)));
  const selectedTarget=targets.has(id) ? id : decisions.find(row=>row.source_id === input)?.canonical_id;
  const relevant=decisions.filter(row=>row.source_id === input || row.canonical_id === selectedTarget);
  if (relevant.some(row=>row.evidence_hash !== hash || !sources.has(row.source_id) || !targets.has(row.canonical_id))) throw Error('Reviewed identity evidence changed. Administrator review is required.');
  const chosen=decisions.find(row=>row.source_id === input && row.evidence_hash === hash && sources.has(row.source_id) && targets.has(row.canonical_id));
  const canonicalId=targets.has(id) ? id : chosen?.canonical_id;
  if (!canonicalId) return null;
  return { canonicalId,aliases:[...new Set([canonicalId,'dolibarr_'+canonicalId,
    ...decisions.filter(row=>row.canonical_id === canonicalId && row.evidence_hash === hash && sources.has(row.source_id)).map(row=>row.source_id)])] };
}
