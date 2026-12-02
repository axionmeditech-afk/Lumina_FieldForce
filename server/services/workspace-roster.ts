type Member = Record<string, unknown> & { id: string; email?: string; companyId?: string; active?: boolean };
const clean = (value: unknown) => String(value ?? "").trim();
const identity = (value: unknown) => clean(value).replace(/^dolibarr_(\d+)$/i, "$1");

/** Saved access is authoritative; legacy snapshots cannot re-add an old workspace. */
export function reconcileWorkspaceRoster(
  legacy: Member[], accounts: Member[], savedAccess: Map<string, string[]>,
  companies: { id: string; name: string }[],
): Member[] {
  const byId = new Map(accounts.map((row) => [identity(row.id), row]));
  const byEmail = new Map<string, Member[]>();
  for (const row of accounts) {
    const email = clean(row.email).toLowerCase();
    if (email) byEmail.set(email, [...byEmail.get(email) || [], row]);
  }
  const companyNames = new Map(companies.map((row) => [row.id, row.name]));
  const people = new Map<string, { row: Member; fallback: Set<string>; aliases: Set<string> }>();
  for (const original of [...legacy, ...accounts]) {
    const emailMatches = byEmail.get(clean(original.email).toLowerCase()) || [];
    const direct = byId.get(identity(original.id));
    if (direct && original.email && direct.email && clean(original.email).toLowerCase() !== clean(direct.email).toLowerCase()) continue;
    const canonical = direct || (emailMatches.length === 1 ? emailMatches[0] : null);
    const row = { ...original, ...canonical, id: identity(canonical?.id || original.id) };
    if (!row.id || row.active === false) continue;
    const previous = people.get(row.id);
    const fallback = previous?.fallback || new Set<string>();
    if (original.companyId) fallback.add(original.companyId);
    const aliases = previous?.aliases || new Set<string>();
    aliases.add(original.id);
    people.set(row.id, { row: { ...previous?.row, ...row }, fallback, aliases });
  }
  return [...people.values()].flatMap(({ row, fallback, aliases }) => {
    let assigned = savedAccess.get(row.id);
    if (!assigned) {
      // Only a single legacy policy may be used without a canonical decision.
      const legacyDecisions = [...aliases].filter((id) => savedAccess.has(id));
      if (legacyDecisions.length === 1) assigned = savedAccess.get(legacyDecisions[0]);
      else if (legacyDecisions.length > 1) assigned = []; // ambiguous: no inferred access
    }
    return [...new Set(assigned ?? fallback)].filter((id) => companyNames.has(id)).map((companyId) => ({
      ...row, companyId, companyName: companyNames.get(companyId), assignedCompanyIds: assigned ?? [...fallback],
    }));
  });
}
