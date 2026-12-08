/** Validate the complete snapshot before any state setter can commit malformed remote data. */
export function assertAccessPanelData(requests: unknown, companies: unknown, employees: unknown): void {
  const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
  const text = (value: unknown) => value == null || typeof value === 'string';
  if (!Array.isArray(requests) || requests.some(row => !record(row) || typeof row.id !== 'string' || !row.id
    || !['name', 'email', 'requestedCompanyName', 'requestedBranch', 'requestedRole', 'approvedRole'].every(key => text(row[key])))) {
    throw new Error('Registration data could not be read. Refresh people; if this continues, ask the administrator to check the server response.');
  }
  if (!Array.isArray(companies) || companies.some(row => !record(row) || typeof row.id !== 'string' || !row.id || typeof row.name !== 'string')) {
    throw new Error('Workspace data could not be read. Refresh people; access changes have not been applied.');
  }
  if (!Array.isArray(employees) || employees.some(row => !record(row)
    || !['name', 'firstname', 'lastname', 'email', 'login', 'branch'].every(key => text(row[key])))) {
    throw new Error('People data could not be read. Refresh people; access changes have not been applied.');
  }
  for (const rows of [requests, companies]) {
    const ids = rows.map(row => row.id);
    if (new Set(ids).size !== ids.length) throw new Error('The server returned duplicate registration or workspace IDs. Refresh people before changing access.');
  }
}
