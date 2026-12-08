import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { FieldRequestError, restorationFailure } from '../lib/field-tracking/request-error';

function harness() {
  let user = '51', aliases = ['51', 'old'], activeOwner = 'old', failProof = false, switchDuringProof = false;
  let sensitiveReads = 0;
  let proofError: Error = Error('offline');
  let online=true,proofReads=0;
  const adapters: Record<string, any> = {
    '@/lib/storage': { getCurrentUser: async () => ({ id: user }) },
    '@react-native-community/netinfo': {fetch:async()=>({isConnected:online})},
    '../api': { getMyTrackingIdentity: async () => { proofReads++;if (failProof) throw proofError; if (switchDuringProof) user = '52'; return { aliases }; } },
    '../request-error': {restorationFailure},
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
    setOnline:(value:boolean)=>{online=value;},proofReads:()=>proofReads,
    setAliases: (value: string[]) => { aliases = value; }, setActiveOwner: (value: string) => { activeOwner = value; },
    failProof: (error=Error('offline')) => { failProof = true; proofError=error; }, switchDuringProof: () => { switchDuringProof = true; } };
}
test('health counts include proven historical queues and never adopt another active account', async () => {
  const h = harness(); const own = await h.read(); assert.equal(own.pending, 3); assert.equal(own.session.employeeId, 'old');
  h.setActiveOwner('other'); const unrelated = await h.read(); assert.equal(unrelated.session, null); assert.equal(unrelated.pending, 3);
  h.setAliases(['51']); const isolated = await h.read(); assert.equal(isolated.pending, 1);
});
test('rejected/invalid proof or account change cannot read or display historical queue statistics', async () => {
  for (const scenario of ['rejected', 'switch', 'invalid']) {
    const h = harness();
    if (scenario === 'rejected') h.failProof(new FieldRequestError('denied',403));
    if (scenario === 'switch') h.switchDuringProof();
    if (scenario === 'invalid') h.setAliases(['old']);
    await assert.rejects(h.read()); assert.equal(h.sensitiveReads(), 0);
  }
});

test('offline alias proof preserves only current-owner health and explicitly marks historical recovery pending',async()=>{
  const h=harness();h.setActiveOwner('51');h.failProof();
  const current=await h.read();assert.equal(current.session.employeeId,'51');assert.equal(current.pending,1);assert.equal(current.historyPending,true);
  h.setActiveOwner('old');const historical=await h.read();assert.equal(historical.session,null);assert.equal(historical.pending,1);
});

test('known offline health skips identity network requests and verifies history again after reconnect',async()=>{
  const h=harness();h.setActiveOwner('51');h.setOnline(false);
  assert.equal((await h.read()).pending,1);assert.equal(h.proofReads(),0);
  h.setOnline(true);const recovered=await h.read();assert.equal(recovered.pending,3);assert.equal(recovered.historyPending,false);assert.equal(h.proofReads(),1);
});
