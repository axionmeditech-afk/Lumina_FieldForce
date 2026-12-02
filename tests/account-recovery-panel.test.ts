import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

function harness() {
  const slots: any[] = [], effects: (() => void)[] = []; let cursor = 0, uuid = 0;
  const calls: any[] = [], reads: string[] = [];
  let load = async () => ({ sourceId: 'old-app', evidenceHash: 'current-proof', current: null, candidates: [], history: [] });
  let decide = async () => ({ canonicalId: '51' });
  const hooks = {
    useState: (initial: any) => { const index = cursor++; if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value: any) => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }]; },
    useRef: (initial: any) => { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect: (work: () => void) => { const index = cursor++; if (!(index in slots)) effects.push(() => { slots[index] = { cleanup: work() }; }); },
  };
  const source = readFileSync('components/AccountRecoveryPanel.tsx', 'utf8');
  const index = source.indexOf('  return <View'); assert(index > 0);
  const instrumented = source.slice(0, index) + 'return { preview,error,busy,message,receipts,inspect,save,refreshReceipts,setSource,setTarget,setReference,setReason,setConfirmed };\n}';
  const adapters: Record<string, any> = { react: hooks, 'react-native': {}, 'expo-crypto': { randomUUID: () => `fixture-decision-${++uuid}` },
    '@/contexts/ThemeContext': { useAppTheme: () => ({ colors: {} }) },
    '@/lib/attendance-api': { previewIdentityResolutionRemote: async (id: string) => { reads.push(id); return load(); },
      getPushReceiptStatusRemote: async () => { reads.push('receipts'); return { counts: {}, windowDays: 7 }; },
      saveIdentityResolutionRemote: async (decision: any) => { calls.push(decision); return decide(); } },
  };
  const module = { exports: {} as any };
  runInNewContext(transformSync(instrumented, { loader: 'tsx', format: 'cjs' }).code, { module, exports: module.exports, Error, JSON, Promise,
    require: (name: string) => { assert(name in adapters, name); return adapters[name]; } });
  return { render: () => { cursor = 0; const result = module.exports.AccountRecoveryPanel(); while (effects.length) effects.shift()!(); return result; },
    load: (next: typeof load) => { load = next; }, decide: (next: typeof decide) => { decide = next; }, calls, reads,
    dispose: () => { for (const slot of slots) slot?.cleanup?.(); } };
}

test('identity review does not poll and requires explicit target, evidence and confirmation', async () => {
  const h = harness(); h.render().setSource('old-app'); h.render(); assert.equal(h.reads.length, 0);
  await h.render().inspect(); await h.render().save(); assert.equal(h.calls.length, 0);
  h.render().setTarget('51'); h.render().setReference('case-1'); h.render().setReason('Verified against account records');
  await h.render().save(); assert.equal(h.calls.length, 0);
  h.render().setConfirmed(true); await h.render().save(); assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].sourceId, 'old-app'); assert.equal(h.calls[0].evidenceHash, 'current-proof');
  assert.equal(h.render().preview, null); assert.match(h.render().message, /saved for account 51/);
  await h.render().refreshReceipts(); assert.equal(h.render().receipts.windowDays, 7);
});

test('identity review coalesces double taps and retries a lost response with the same decision ID', async () => {
  const h = harness(); await h.render().inspect();
  const form = h.render(); form.setTarget('51'); form.setReference('case-1'); form.setReason('Verified account owner'); form.setConfirmed(true);
  let reject!: (error: Error) => void; h.decide(() => new Promise((_yes, no) => { reject = no; }));
  const pending = h.render().save(); await h.render().save(); assert.equal(h.calls.length, 1);
  reject(Error('Response lost')); await pending; assert.equal(h.render().error, 'Response lost');
  h.decide(async () => ({ canonicalId: '51' })); await h.render().save();
  assert.equal(h.calls.length, 2); assert.equal(h.calls[0].requestId, h.calls[1].requestId);
});

test('identity preview ignores a late response after the account or workspace panel unmounts', async () => {
  const h = harness(); let resolve!: (value: any) => void; h.load(() => new Promise(yes => { resolve = yes; }));
  const pending = h.render().inspect(); h.dispose(); resolve({ sourceId: 'old-app' }); await pending;
  assert.equal(h.render().preview, null);
});
