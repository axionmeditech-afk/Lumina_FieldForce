import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { registerFieldTrackingRoutes, resolveCanonicalEmployeeId } from '../server/routes/field-tracking.routes';
import type { AttendanceRecord } from '../lib/types';

test('employee routing is rejected without check-in and without an assigned visit', async () => {
  const app = express();
  app.use(express.json());
  let active: AttendanceRecord | null = null;
  const pool = {
    execute: async () => [[], []],
  } as any;

  registerFieldTrackingRoutes(app, {
    requireAuth: (req: any, _res: any, next: any) => {
      req.auth = { sub: 'employee-1', role: 'employee' };
      next();
    },
    getMySqlPool: async () => pool,
    isMySqlStateEnabled: () => true,
    resolveRequestCompanyId: async () => 'company-1',
    getRequestUser: () => ({ companyId: 'company-1', companyIds: ['company-1'] }),
    findActiveAttendance: async () => active,
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const postRoute = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${address.port}/api/field-tracking/route`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      origin: { latitude: 23.02, longitude: 72.57 },
      destination: { latitude: 23.03, longitude: 72.58, name: 'Assigned place' },
      travelMode: 'auto',
      ...body,
    }),
  });

  try {
    const checkedOut = await postRoute({ assignmentId: '6b681a22-c011-4fe5-8203-708c563c0a9c' });
    assert.equal(checkedOut.status, 403);
    assert.equal((await checkedOut.json() as any).code, 'CHECK_IN_REQUIRED');

    active = {
      id: 'attendance-1', userId: 'employee-1', userName: 'Employee', companyId: 'company-1',
      type: 'checkin', timestamp: new Date().toISOString(),
    };
    const noAssignment = await postRoute({});
    assert.equal(noAssignment.status, 400);
    assert.equal((await noAssignment.json() as any).code, 'ASSIGNMENT_REQUIRED');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('checkout lifecycle immediately notifies active visit navigation', async () => {
  const { notifyVisitNavigationCheckout, subscribeToVisitNavigationCheckout } = await import('../lib/field-tracking/visit-navigation-lifecycle');
  let notifications = 0;
  const unsubscribe = subscribeToVisitNavigationCheckout(() => { notifications += 1; });
  notifyVisitNavigationCheckout();
  await Promise.resolve();
  assert.equal(notifications, 1);
  unsubscribe();
  notifyVisitNavigationCheckout();
  await Promise.resolve();
  assert.equal(notifications, 1);
});

test('visit assignment identities use approved evidence and fail closed on database errors', async () => {
  const pool = { query: async (sql: string) => {
      if (sql.includes("lff_identity_resolutions")) return [[]];
    if (sql.includes('nmy5_user')) return [[{ rowid: 51, email: 'worker@example.com' }]];
    if (sql.includes('lff_users')) return [[{ id: 'legacy-app-user-id', email: 'worker@example.com' }]];
    return [[{ id: 'request-id', email: 'worker@example.com' }]];
  } } as any;
  for (const id of ['legacy-app-user-id', 'access_request-id', 'dolibarr_51']) {
    assert.equal(await resolveCanonicalEmployeeId(pool, id), '51');
  }
  await assert.rejects(resolveCanonicalEmployeeId({ query: async () => { throw Error('database offline'); } } as any, 'dolibarr_51'), /database offline/);
});

test('tracking heartbeat updates liveness independently from route geometry', async () => {
  const updates: { sql: string; params: unknown[] }[] = [];
  const pool = {
    query: async () => [[], []],
    execute: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('UPDATE lff_tracking_sessions') && sql.includes('last_heartbeat_at=NOW(3)')) {
        updates.push({ sql, params });
        return [{ affectedRows: 1 }, []];
      }
      return [[], []];
    },
  } as any;
  const app = express();
  app.use(express.json());
  registerFieldTrackingRoutes(app, {
    requireAuth: (req: any, _res: any, next: any) => {
      req.auth = { sub: 'employee-1', role: 'employee' };
      next();
    },
    getMySqlPool: async () => pool,
    isMySqlStateEnabled: () => true,
    resolveRequestCompanyId: async () => 'company-1',
    getRequestUser: () => ({ companyId: 'company-1', companyIds: ['company-1'] }),
    findActiveAttendance: async () => null,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/field-tracking/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: '6b681a22-c011-4fe5-8203-708c563c0a9c',
        companyId: 'company-1',
        runtimeState: 'stationary',
        pendingPoints: 3,
        lastCapturedAt: '2026-11-23T06:00:00.000Z',
        accuracy: 14,
        lastError: null,
        samplingProfile: 'stationary',
      }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as any).ok, true);
    assert.equal(updates.length, 1);
    assert.equal(updates[0]!.params[5], 'stationary');
    assert.equal(updates[0]!.params[6], 3);
    assert.equal(updates[0]!.params[8], 'stationary');
    assert.match(updates[0]!.sql, /gap_count=gap_count\+IF/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
