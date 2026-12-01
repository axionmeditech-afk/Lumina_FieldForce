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

/** The API may return one row per employee/workspace; the admin card is one per person. */
export function coalesceEmployeeRoster(rows: DolibarrUser[]): DolibarrUser[] {
  const byIdentity = new Map<string, DolibarrUser>();
  for (const row of rows) {
    const id = rowId(row);
    const email = String(row.email || "").trim().toLowerCase();
    const key = email ? `email:${email}` : `id:${id}`;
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
