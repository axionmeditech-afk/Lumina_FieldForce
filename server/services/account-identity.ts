type IdentityRow = { rowid?: unknown; email?: unknown; login?: unknown };
const key = (value: unknown) => String(value ?? '').trim().toLowerCase();

/** Email and login are separate identifiers; a shared email prefix proves nothing. */
export function selectAccountIdentity<T extends IdentityRow>(
  rows: T[], input: { email?: string; login?: string; directId?: string },
): T | null {
  const email = key(input.email);
  const matches = input.directId
    ? rows.filter((row) => String(row.rowid) === input.directId)
    : email ? rows.filter((row) => key(row.email) === email)
      : input.login ? rows.filter((row) => key(row.login) === key(input.login)) : [];
  if (matches.length > 1) throw new Error('Multiple accounts match this identity. Resolve duplicate accounts before saving.');
  const match = matches[0] ?? null;
  if (match && email && key(match.email) !== email) {
    throw new Error('The account ID and email no longer match. Refresh Account & Access before saving.');
  }
  return match;
}
