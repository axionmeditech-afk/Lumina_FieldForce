import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { IdentityRecoveryError } from '../server/services/identity-recovery';
import { AccountDisabledError, assertAccountEnabled } from '../server/services/account-controls';
import { FieldRequestError, restorationFailure } from '../lib/field-tracking/request-error';

function harness(failure?: Error) {
  const source = resolve('server/routes/field-tracking.routes.ts');
  const requireSource = createRequire(source);
  const module = { exports: {} as any };
  const handlers = new Map<string, any>();
  const identity = { canonicalId: '51', aliases: ['51', 'dolibarr_51', 'old-app'] };
  const connection = { fixture: true };
  let locks = 0, policyReads = 0, attendanceReads = 0;
  runInNewContext(transformSync(readFileSync(source, 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, console,
    require: (name: string) => name === '../services/attendance-lock' ? {
      attendanceConnection: { getStore: () => connection },
      getAttendanceIdentity: async () => identity,
      withAttendanceLock: async (id: string, work: () => Promise<unknown>) => {
        assert.equal(id, 'old-app'); locks++; if (failure) throw failure; return work();
      },
    } : name === '@/server/services/tracking-policy' ? {
      isTrackingEnabled: async (db: unknown, id: string) => {
        assert.equal(db, connection); assert.equal(id, '51'); policyReads++; return true;
      },
    } : requireSource(name),
  });
  module.exports.registerFieldTrackingRoutes({
    get: (path: string, ...args: any[]) => handlers.set(path, args.at(-1)), post: () => {}, delete: () => {},
  }, {
    requireAuth: () => {}, isMySqlStateEnabled: () => true,
    getMySqlPool: async () => { throw Error('No real database is permitted in this fixture'); },
    findActiveAttendance: async (id: string) => {
      assert.equal(id, '51'); attendanceReads++;
      return { id: 'checkin', userId: '51', companyId: 'office', timestamp: '2026-12-02T04:00:00Z' };
    },
  });
  return {
    counts: () => ({ locks, policyReads, attendanceReads }),
    request: async (signedIn = true) => {
      let status = 200, body: any, cache: string | undefined;
      const res = { status: (code: number) => { status = code; return res; },
        set: (key: string, value: string) => { assert.equal(key, 'Cache-Control'); cache = value; return res; },
        json: (value: any) => { body = value; return res; } };
      await handlers.get('/api/field-tracking/restoration')({ auth: signedIn ? { sub: 'old-app' } : undefined }, res);
      return { status, body, cache };
    },
  };
}

test('restoration reads canonical policy and attendance under the same lock and disables caching', async () => {
  const h = harness(); const result = await h.request();
  assert.equal(result.status, 200); assert.equal(result.cache, 'no-store');
  assert.deepEqual(Array.from(result.body.aliases), ['51', 'dolibarr_51', 'old-app']);
  assert.equal(result.body.enabled, true); assert.equal(result.body.active.userId, '51');
  assert.deepEqual(h.counts(), { locks: 1, policyReads: 1, attendanceReads: 1 });
  assert.equal((await h.request(false)).status, 401);
  assert.equal(h.counts().locks, 1);
});

test('identity and deactivation failures cannot masquerade as temporary restoration outages', async () => {
  for (const [error, status, code, offline] of [
    [new IdentityRecoveryError('private identity evidence'), 409, 'IDENTITY_CONFLICT', false],
    [new AccountDisabledError(), 403, 'ACCOUNT_DISABLED', false],
    [new Error('private database connection detail'), 503, undefined, true],
  ] as const) {
    const h = harness(error); const result = await h.request();
    assert.equal(result.status, status); assert.equal(result.body.code, code);
    assert.equal(restorationFailure(new FieldRequestError(result.body.message, status)).canContinueOffline, offline);
    assert.doesNotMatch(JSON.stringify(result.body), /private/);
    assert.deepEqual(h.counts(), { locks: 1, policyReads: 0, attendanceReads: 0 });
  }
});

test('stored disable markers raise the typed rejection while database faults remain retryable faults', async () => {
  await assert.rejects(assertAccountEnabled({ query: async () => [[{ user_id: '51' }]] } as any, ['51']), AccountDisabledError);
  await assertAccountEnabled({ query: async () => [[]] } as any, ['51']);
  const outage = new Error('fixture database unavailable');
  await assert.rejects(assertAccountEnabled({ query: async () => { throw outage; } } as any, ['51']), error => error === outage);
});
