import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { transformSync } from 'esbuild';

test('protected HTTP routes reject revoked sessions; DB outages retain retryable 503 and fresh tokens differ within one second', async () => {
  const requireModule = createRequire(import.meta.url);
  const module = { exports: {} as any }; let active = true, offline = false, checks = 0;
  runInNewContext(transformSync(readFileSync('server/auth.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, Date, console, process: { env: { JWT_SECRET: 'fixture-secret-only' } },
    require: (name: string) => name.endsWith('mysql-state') ? { isMySqlStateEnabled: () => true, getMySqlPool: async () => ({}) }
      : name.endsWith('account-controls') ? { isStoredSessionActive: async () => { checks++; if (offline) throw Error('DB down'); return active; } }
        : name.includes('role-access') ? { isSalesRole: () => false } : requireModule(name),
  });
  const auth = module.exports;
  const payload = { sub: '51', role: 'employee', email: 'fixture@example.test', deviceId: 'phone' };
  const token = auth.signJwt(payload); assert.notEqual(auth.signJwt(payload), token);
  const invoke = async (bearer = token) => {
    let status = 200, next = 0;
    await auth.requireAuth({ header: () => 'Bearer ' + bearer }, { status(code: number) { status = code; return this; }, json() {} }, () => { next++; });
    return { status, next };
  };
  assert.deepEqual(await invoke(), { status: 200, next: 1 });
  active = false; assert.deepEqual(await invoke(), { status: 401, next: 0 });
  offline = true; assert.deepEqual(await invoke(), { status: 503, next: 0 });
  assert.deepEqual(await invoke('invalid'), { status: 401, next: 0 }); assert.equal(checks, 3);
});
