import type { RecoveredIdentity } from './identity-recovery';

/** Request-scoped projection only. Original attendance and session rows stay intact. */
export function projectLiveDirectory(
  attendance: any[], sessions: any[], resolve: (id: string) => RecoveredIdentity,
) {
  const owners = new Map<string, string>();
  const canonical = (value: unknown) => {
    const id = String(value ?? '').trim();
    if (!id) throw Error('Live attendance has no account identity. Administrator review is required.');
    if (!owners.has(id)) {
      const identity = resolve(id);
      for (const alias of identity.aliases) owners.set(alias, identity.canonicalId);
    }
    return owners.get(id)!;
  };
  const key = (row: any) => JSON.stringify([String(row.company_id), canonical(row.employee_id)]);
  const latest = new Map<string, any>();
  // SQL supplies stable event order including server timestamp/id tie breaks.
  for (const row of attendance) latest.set(key(row), { ...row, employee_id: canonical(row.employee_id) });
  const checkedInRows = [...latest.values()].filter((row) => row.attendance_type === 'checkin');
  const sessionsByIdentity = new Map<string, any>();
  const timestamp = (value: unknown) => value instanceof Date ? +value : Date.parse(String(value ?? '')) || 0;
  for (const row of sessions) {
    const identity = key(row), prior = sessionsByIdentity.get(identity);
    const newer = !prior || timestamp(row.started_at) > timestamp(prior.started_at)
      || (timestamp(row.started_at) === timestamp(prior.started_at) && (timestamp(row.updated_at) > timestamp(prior.updated_at)
        || (timestamp(row.updated_at) === timestamp(prior.updated_at) && String(row.session_id) > String(prior.session_id))));
    if (newer) sessionsByIdentity.set(identity, row);
  }
  return { checkedInRows, sessionFor: (row: any) => sessionsByIdentity.get(key(row)) };
}
