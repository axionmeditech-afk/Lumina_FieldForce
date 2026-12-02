import type { DolibarrUser } from "./attendance-api";

function rowId(user: DolibarrUser): string {
  return String(user.rowid || user.id || user.user_id || "").trim();
}

function companyIds(user: DolibarrUser): string[] {
  return Array.from(new Set([
    ...(Array.isArray(user.assignedCompanyIds) ? user.assignedCompanyIds : []),
    user.companyId,
  ].map((id) => String(id || "").trim()).filter(Boolean)));
}

/** Coalesce workspace rows by account ID. Shared email alone cannot merge accounts. */
export function coalesceEmployeeRoster(rows: DolibarrUser[]): DolibarrUser[] {
  const byIdentity = new Map<string, DolibarrUser>();
  for (const row of rows) {
    const id = rowId(row);
    const email = String(row.email || "").trim().toLowerCase();
    const canonical = id.replace(/^dolibarr_(\d+)$/i, '$1');
    const key = id ? `id:${canonical}` : `email:${email}`;
    if (!email && !id) continue;
    const previous = byIdentity.get(key);
    if (!previous) {
      byIdentity.set(key, { ...row, assignedCompanyIds: companyIds(row) });
      continue;
    }
    const next = /^\d+$/.test(id) && !/^\d+$/.test(rowId(previous)) ? row : previous;
    byIdentity.set(key, {
      ...next,
      assignedCompanyIds: Array.from(new Set([...companyIds(previous), ...companyIds(row)])),
    });
  }
  return Array.from(byIdentity.values());
}
