import type { DolibarrUser } from "./attendance-api";

export function employeeAccessKey(employee: DolibarrUser): string {
  return String(employee.rowid || employee.id || employee.user_id || employee.email || employee.login || "").trim();
}

/** Keep only explicit edits. Untouched controls must always read the fresh server roster. */
export function retainEmployeeAccessDrafts<T>(
  drafts: Record<string, T>,
  previousRoster: DolibarrUser[],
  nextRoster: DolibarrUser[],
): Record<string, T> {
  const nextIds = new Set(nextRoster.map(employeeAccessKey));
  const previousById = new Map(previousRoster.map((employee) => [employeeAccessKey(employee), employee]));
  const nextById = new Map(nextRoster.map((employee) => [employeeAccessKey(employee), employee]));
  const emailOf = (employee?: DolibarrUser) => String(employee?.email || '').trim().toLowerCase();
  const previousEmailCount = new Map<string, number>();
  for (const employee of previousRoster) {
    const email = emailOf(employee);
    if (email) previousEmailCount.set(email, (previousEmailCount.get(email) || 0) + 1);
  }
  const nextByEmail = new Map<string, string[]>();
  for (const employee of nextRoster) {
    const email = String(employee.email || "").trim().toLowerCase();
    if (email) nextByEmail.set(email, [...(nextByEmail.get(email) || []), employeeAccessKey(employee)]);
  }
  const retained: Record<string, T> = {};
  for (const [id, value] of Object.entries(drafts)) {
    if (nextIds.has(id)) {
      const before = emailOf(previousById.get(id)), after = emailOf(nextById.get(id));
      if (before && before !== after) continue; // Reused/changed ID: do not apply another person's draft.
      retained[id] = value;
      continue;
    }
    const email = String(previousById.get(id)?.email || "").trim().toLowerCase();
    const matches = nextByEmail.get(email) || [];
    // IDs can change when an approved request becomes an app/Dolibarr account.
    // Never guess from a name or email local-part, or move an ambiguous draft.
    const canonical = (value: string) => value.replace(/^dolibarr_(\d+)$/i, '$1');
    const numericOwnerChanged = /^\d+$/.test(canonical(id)) && matches.length === 1 && canonical(id) !== canonical(matches[0]);
    if (matches.length === 1 && previousEmailCount.get(email) === 1 && !numericOwnerChanged && !Object.prototype.hasOwnProperty.call(drafts, matches[0])) {
      retained[matches[0]] = value;
    }
  }
  return retained;
}

export function sameWorkspaceSelection(left: string[], right: string[]): boolean {
  const leftIds = new Set(left);
  const rightIds = new Set(right);
  return leftIds.size === rightIds.size && [...leftIds].every((id) => rightIds.has(id));
}
