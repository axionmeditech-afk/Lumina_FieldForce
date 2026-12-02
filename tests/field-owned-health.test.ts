import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

function harness() {
  let user = '51', aliases = ['51', 'old'], activeOwner = 'old', failProof = false, switchDuringProof = false;
  let sensitiveReads = 0;
  const adapters: Record<string, any> = {
    '@/lib/storage': { getCurrentUser: async () => ({ id: user }) },
    '../api': { getMyTrackingIdentity: async () => { if (failProof) throw Error('offline'); if (switchDuringProof) user = '52'; return { aliases }; } },
    './database': {
      getActiveSession: async () => ({ id: 'active', employeeId: activeOwner }), getPendingOwners: async () => ['old', '51', 'other'],
      countPending: async (owners: string[]) => { sensitiveReads++; assert.ok(!owners.includes('other')); return owners.includes('old') ? 3 : 1; },
      getOldestPendingAt: async (owners: string[]) => { assert.ok(!owners.includes('other')); return '2026-12-01T01:00:00Z'; },
    },
  };
  const module = { exports: {} as any };
  runInNewContext(transformSync(readFileSync('lib/field-tracking/tracking/owned-health.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code,
    { module, exports: module.exports, Error, Promise, require: (name: string) => { assert.ok(name in adapters); return adapters[name]; } });
  return { read: () => module.exports.readOwnedTrackingHealth('51'), sensitiveReads: () => sensitiveReads,
    setAliases: (value: string[]) => { aliases = value; }, setActiveOwner: (value: string) => { activeOwner = value; },
    failProof: () => { failProof = true; }, switchDuringProof: () => { switchDuringProof = true; } };
}
test('health counts include proven historical queues and never adopt another active account', async () => {
  const h = harness(); const own = await h.read(); assert.equal(own.pending, 3); assert.equal(own.session.employeeId, 'old');
  h.setActiveOwner('other'); const unrelated = await h.read(); assert.equal(unrelated.session, null); assert.equal(unrelated.pending, 3);
  h.setAliases(['51']); const isolated = await h.read(); assert.equal(isolated.pending, 1);
});
test('unavailable/invalid proof or account change cannot read or display historical queue statistics', async () => {
  for (const scenario of ['offline', 'switch', 'invalid']) {
    const h = harness();
    if (scenario === 'offline') h.failProof();
    if (scenario === 'switch') h.switchDuringProof();
    if (scenario === 'invalid') h.setAliases(['old']);
    await assert.rejects(h.read()); assert.equal(h.sensitiveReads(), 0);
  }
});
