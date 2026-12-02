import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { registerCompanyRoutes } from '../server/routes/companies.routes';
import { normalizeWorkspaceShift } from '../server/services/attendance-shifts';

test('workspace shift survives create/edit/reopen; omitted field preserves it and invalid payload cannot reset it', async () => {
  const profiles = new Map<string, string>();
  const read = () => [...profiles.values()].map((raw) => JSON.parse(raw));
  const app = express(); app.use(express.json());
  registerCompanyRoutes(app, {
    requireAuth: (_req: any, _res: any, next: any) => next(),
    requireRoles: () => (req: any, res: any, next: any) => req.headers['x-role'] === 'admin' ? next() : res.sendStatus(403),
    isMySqlStateEnabled: () => true, ensureCompaniesTableInMySql: async () => {},
    getMySqlPool: async () => ({ query: async () => [[]] }),
    listCompaniesFromMySql: async () => read(),
    normalizeWhitespace: (v: string) => v.trim(), firstString: (v: string) => v,
    normalizeCompanyProfilePayload: (v: any) => ({ ...v, attendanceShift: normalizeWorkspaceShift(v.attendanceShift) }),
    upsertCompanyProfileInMySql: async (v: any) => { profiles.set(v.id, JSON.stringify(v)); return JSON.parse(profiles.get(v.id)!); },
    updateCompanyProfileInMySql: async (id: string, patch: any) => {
      const current = profiles.get(id); if (!current) return null;
      const updated = { ...JSON.parse(current),...patch,id };
      profiles.set(id,JSON.stringify(updated)); return updated;
    },
    persistCompaniesLegacyStateFromMySql: async () => {},
    getCompanyIdFromName: () => 'office', randomUUID: () => '12345678',
  });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const send = (path: string, body: unknown, method = 'PUT', role = 'admin') => fetch(base + path, {
    method, headers: { 'content-type': 'application/json', 'x-role': role }, body: JSON.stringify(body),
  });
  try {
    const original = normalizeWorkspaceShift({ active: true, startTime: '20:00', endTime: '06:00', workingDays: [1, 3, 5] });
    const created = await send('/api/companies', { name: 'Office', attendanceShift: original }, 'POST');
    assert.equal(created.status, 201);
    const id = (await created.json()).id;
    let response = await fetch(base + '/api/companies');
    assert.deepEqual((await response.json())[0].attendanceShift, original);
    const updated = { ...original, startTime: '21:30', workingDays: [2, 4] };
    assert.equal((await send('/api/companies/' + id, { attendanceShift: updated })).status, 200);
    assert.equal((await send('/api/companies/' + id, { name: 'Renamed' })).status, 200);
    response = await fetch(base + '/api/companies');
    assert.deepEqual((await response.json())[0].attendanceShift, updated);
    for (const invalid of [null, false, { ...updated, startTime: '25:00' }, { ...updated, workingDays: [] }]) {
      assert.equal((await send('/api/companies/' + id, { attendanceShift: invalid })).status, 400);
    }
    assert.equal((await send('/api/companies/' + id, { attendanceShift: original }, 'PUT', 'employee')).status, 403);
    assert.deepEqual(read()[0].attendanceShift, updated);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
