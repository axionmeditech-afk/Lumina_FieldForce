import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveAttendanceDeliveryConfig, sendAttendanceDelivery } from '../server/services/attendance-delivery';
import type { AttendanceRecord } from '../lib/types';
import { parseReconciliationDecision } from '../server/services/attendance-reconciliation';

const record = { id:'stable-event',userId:'51',type:'checkout',userName:'Fixture',approvalStatus:'approved',requiresReview:false,
  actionSource:'shift_cutoff',timestamp:'2026-12-02T14:30:00Z',timestampServer:'2026-12-02T17:00:00Z' } as AttendanceRecord;
const config = { enabled:true,endpoint:'https://fixture.invalid',apiKey:'fixture-only' };

test('payroll config uses verified identity, honors disabled canonical config and holds identity conflicts',async () => {
  const lookups:string[] = [];
  const disabled = { ...config,enabled:false };
  const deps = { identity:async()=>({ canonicalId:'canonical' }),
    configForUser:async(id:string)=>{ lookups.push(id); return id === 'canonical' ? disabled : config; },fallback:{} };
  assert.equal(await resolveAttendanceDeliveryConfig(record,deps),disabled);
  assert.deepEqual(lookups,['canonical']); lookups.length=0;
  await assert.rejects(resolveAttendanceDeliveryConfig(record,{ ...deps,identity:async()=>{ throw Error('ambiguous owner'); } }),/ambiguous owner/);
  assert.deepEqual(lookups,[]);
  assert.equal(await resolveAttendanceDeliveryConfig(record,{ ...deps,configForUser:async(id)=>id === record.userId ? config : null }),config);
  const fallback = { enabled:false };
  assert.equal(await resolveAttendanceDeliveryConfig(record,{ ...deps,configForUser:async()=>null,fallback }),fallback);
});

test('delivery uses a stable event ID and cutoff time, one bounded request and no automatic ambiguous retry',async () => {
  let calls = 0;
  const result = await sendAttendanceDelivery(record,config,(async (_url:any,options:any) => {
    calls++; assert.equal(options.headers['Idempotency-Key'],'attendance:stable-event');
    const payload = JSON.parse(options.body); assert.equal(payload.attendance_id,record.id); assert.equal(payload.check_time,record.timestamp);
    assert(options.signal); assert.equal(options.redirect,'error'); throw Error('socket closed after remote commit');
  }) as typeof fetch);
  assert.equal(calls,1); assert.equal(result.status,'uncertain'); assert(!result.reason?.includes('socket'));
});

test('configuration failures and unapproved records make no remote call; HTTP errors are held for reconciliation',async () => {
  let calls = 0; const send = (async () => { calls++; return { ok:false,status:503 }; }) as unknown as typeof fetch;
  assert.equal((await sendAttendanceDelivery(record,{},send)).status,'pending');
  assert.equal((await sendAttendanceDelivery(record,{ ...config,enabled:false },send)).status,'pending');
  assert.equal((await sendAttendanceDelivery({ ...record,approvalStatus:'pending' },config,send)).status,'rejected');
  assert.equal(calls,0);
  assert.equal((await sendAttendanceDelivery(record,config,send)).status,'uncertain'); assert.equal(calls,1);
  const success = await sendAttendanceDelivery(record,config,(async () => new Response(null,{ status:200 })) as typeof fetch);
  assert.equal(success.status,'delivered');
});

test('queued owner changes block payroll config lookup instead of using a new account configuration',async () => {
  let lookups=0;
  await assert.rejects(resolveAttendanceDeliveryConfig(record,{ expectedOwner:'original',identity:async()=>({ canonicalId:'replacement' }),configForUser:async()=>{ lookups++; return config; },fallback:config }),/conflicts/);
  assert.equal(lookups,0);
});

test('reconciliation requires explicit confirmation, stable request ID, attempt and bounded evidence',()=>{
  const decision={ requestId:'test-review-00000001',expectedAttempts:2,action:'retry_not_received',evidenceReference:' case-51 ',reason:' Remote support confirmed no record ',confirmed:true };
  const parsed=parseReconciliationDecision(decision); assert.equal(parsed.evidenceReference,'case-51'); assert.equal(parsed.reason,'Remote support confirmed no record');
  for (const patch of [{ confirmed:false },{ requestId:'' },{ expectedAttempts:0 },{ expectedAttempts:1.2 },{ action:'force_retry' },{ evidenceReference:'' },{ evidenceReference:'x'.repeat(192) },{ reason:'yes' },{ reason:'x'.repeat(1001) }]) {
    assert.throws(()=>parseReconciliationDecision({ ...decision,...patch }),/Confirm/);
  }
});
