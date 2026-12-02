import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { isTrackingEnabled, listTrackingPolicies, saveTrackingPolicy } from '../server/services/tracking-policy';
import { registerTrackingPolicyRoutes } from '../server/routes/tracking-policy.routes';

test('all user roles default to tracking on and admin OFF survives a fresh read', async () => {
  const settings = new Map<string, number>();
  const pool = {
    query: async () => [[]],
    execute: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('CREATE TABLE')) return [{}, []];
      if (sql.includes('INSERT INTO lff_tracking_policy')) {
        settings.set(String(params[0]), Number(params[1]));
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('SELECT enabled')) {
        const value = settings.get(String(params[0]));
        return [value == null ? [] : [{ enabled: value }], []];
      }
      if (sql.includes('SELECT user_id, enabled')) {
        return [[...settings].map(([user_id, enabled]) => ({ user_id, enabled })), []];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as any;
  assert.equal(await isTrackingEnabled(pool, 'dolibarr_51'), true);
  assert.equal(await saveTrackingPolicy(pool, 'dolibarr_51', false, 'admin'), false);
  assert.equal(await isTrackingEnabled(pool, '51'), false);
  assert.equal((await listTrackingPolicies(pool))['dolibarr_51'], false);
  assert.equal(await saveTrackingPolicy(pool, '51', true, 'admin'), true);
});

test('admin tracking switch is saved and read back for the signed-in user', async () => {
  const settings = new Map<string, number>();
  const pool = {
    query: async (sql:string) => [sql.includes('lff_identity_resolutions') ? [] : [{ rowid: 51 }], []],
    execute: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('CREATE TABLE')) return [{}, []];
      if (sql.includes('INSERT INTO lff_tracking_policy')) {
        settings.set(String(params[0]), Number(params[1]));
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('SELECT enabled')) {
        const value = settings.get(String(params[0]));
        return [value == null ? [] : [{ enabled: value }], []];
      }
      if (sql.includes('SELECT user_id, enabled')) return [[...settings].map(([user_id, enabled]) => ({ user_id, enabled })), []];
      return [[], []];
    },
  } as any;
  const app = express();
  app.use(express.json());
  registerTrackingPolicyRoutes(app, {
    requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: '51', role: 'admin' }; next(); },
    requireRoles: () => (_req: any, _res: any, next: any) => next(),
    getMySqlPool: async () => pool,
    listEmployeesFromMySql: async () => [],
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const saved = await fetch(`${base}/api/admin/tracking-policies/dolibarr_51`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    });
    assert.equal(saved.status, 200);
    const mine = await fetch(`${base}/api/field-tracking/policy`);
    assert.equal((await mine.json() as any).enabled, false);
    const list = await fetch(`${base}/api/admin/tracking-policies`);
    assert.equal((await list.json() as any).policies['dolibarr_51'], false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('approved access-request user can save tracking even without a Dolibarr or legacy roster row', async () => {
  const settings = new Map<string, number>();
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM nmy5_user') || sql.includes('FROM lff_users')) return [[], []];
      if (sql.includes('FROM lff_access_requests')) return [String(params[0]) === 'request-7' ? [{ id: 'request-7' }] : [], []];
      return [[], []];
    },
    execute: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO lff_tracking_policy')) settings.set(String(params[0]), Number(params[1]));
      if (sql.includes('SELECT enabled')) return [settings.has(String(params[0])) ? [{ enabled: settings.get(String(params[0])) }] : [], []];
      return [{ affectedRows: 1 }, []];
    },
  } as any;
  const app = express();
  app.use(express.json());
  registerTrackingPolicyRoutes(app, {
    requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: 'admin', role: 'admin' }; next(); },
    requireRoles: () => (_req: any, _res: any, next: any) => next(),
    getMySqlPool: async () => pool,
    listEmployeesFromMySql: async () => [],
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const saved = await fetch(`${base}/api/admin/tracking-policies/access_request-7`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    });
    assert.equal(saved.status, 200, JSON.stringify(await saved.json()));
    assert.equal(settings.get('access_request-7'), 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
