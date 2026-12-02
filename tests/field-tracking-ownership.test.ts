import assert from 'node:assert/strict';
import test from 'node:test';
import { registerFieldTrackingRoutes, trackingEmployeeIdMatches } from '../server/routes/field-tracking.routes';

test('tracking ownership accepts only the same identity or its existing numeric Dolibarr alias', () => {
  assert.equal(trackingEmployeeIdMatches('dolibarr_51', '51'), true);
  assert.equal(trackingEmployeeIdMatches('51', 'dolibarr_51'), true);
  assert.equal(trackingEmployeeIdMatches('request-a', 'request-a'), true);
  assert.equal(trackingEmployeeIdMatches('request-a', 'request-b'), false);
  assert.equal(trackingEmployeeIdMatches('dolibarr_51', '52'), false);
  assert.equal(trackingEmployeeIdMatches('', ''), false);
});

test('offline batch owner mismatch is rejected before a session can be bound to the new token subject', async () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const app: any = {
    get: () => undefined,
    post: (route: string, ...middleware: any[]) => { handlers.set(route, middleware.at(-1)); },
    delete: () => undefined,
  };
  let databaseAccess = 0;
  registerFieldTrackingRoutes(app, {
    requireAuth: (_req, _res, next) => next(),
    getMySqlPool: async () => { databaseAccess += 1; throw new Error('unexpected database access'); },
    isMySqlStateEnabled: () => true,
    resolveRequestCompanyId: async () => 'shared-office',
    getRequestUser: () => ({ companyId: 'shared-office' }),
    findActiveAttendance: async () => null,
  });
  const sessionId = '9a3ef778-9073-4e6f-9533-45adb13b24cb';
  const req = {
    auth: { sub: 'B', role: 'employee' },
    body: {
      sessionId, employeeId: 'A', companyId: 'shared-office',
      sessionStartedAt: '2026-12-01T01:00:00.000Z',
      points: [{
        pointId: 'c19b060b-3b7c-4e0e-99bf-63fd67213c34', sessionId, sequence: 1,
        latitude: 20, longitude: 70, accuracy: 10, speed: 1, heading: null, battery: null,
        mocked: false, capturedAt: '2026-12-01T01:00:05.000Z',
        routeEligible: true, rejectionReason: null,
      }],
    },
  };
  let status = 200;
  let body: any;
  const res = { status: (value: number) => { status = value; return res; }, json: (value: any) => { body = value; return res; } };
  await handlers.get('/api/field-tracking/locations/batch')!(req, res);
  assert.equal(status, 409);
  assert.match(body.message, /another account/);
  assert.equal(databaseAccess, 0);
});
