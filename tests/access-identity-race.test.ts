import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { registerUserRoutes } from '../server/routes/users.routes';

test('Save Access refuses an identity that changed after lookup, before opening its write transaction', async () => {
  let transactions = 0;
  const pool = {
    query: async () => [[{ rowid: 51, email: 'worker@example.test', login: 'worker' }]],
    execute: async () => [{ affectedRows: 0 }],
    getConnection: async () => { transactions++; throw Error('Must not write'); },
  };
  const app = express(); app.use(express.json());
  const trim = (v: unknown) => String(v || '').trim();
  registerUserRoutes(app, {
    getMySqlPool: async () => pool,
    requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: 'admin', role: 'admin' }; next(); },
    requireRoles: () => (_req: any, _res: any, next: any) => next(),
    getRequestUser: () => ({ id: 'admin', name: 'Test admin', email: 'admin@example.test' }),
    normalizeWhitespace: trim, normalizeEmail: trim, normalizeLoginKey: trim, normalizeRole: trim,
    normalizeCompanyIds: (ids: string[]) => ids, isSalesRole: () => false, normalizeDepartmentForRole: () => 'Test',
    getCompanyProfilesByIds: async () => new Map([['office', { id: 'office', name: 'Office' }]]),
    withAttendanceLock: async (_: string, work: () => Promise<void>) => work(),
    getAttendanceIdentity: async () => ({ canonicalId: '52', aliases: ['51', '52'] }),
  });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  try {
    const result = await fetch('http://127.0.0.1:' + address.port + '/api/users/51/access', {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'employee', companyIds: ['office'] }),
    });
    assert.equal(result.status, 500); assert.match((await result.json()).message, /identity changed.*Reload/);
    assert.equal(transactions, 0);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
