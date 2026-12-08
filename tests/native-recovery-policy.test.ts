import assert from 'node:assert/strict';
import test from 'node:test';
import { decideNativeRecovery } from '../lib/field-tracking/tracking/native-recovery';
import { readCaptureDiagnostics } from '../lib/field-tracking/tracking/capture-diagnostics';
import { diagnosticSqlite } from './helpers/diagnostics-fixture';
const now=Date.parse('2026-12-04T01:00:00Z');
const input={sessionId:'night',startedAt:'2026-12-03T15:30:00Z',now,registered:true,visible:true,explicit:false,captureRaw:null,attemptRaw:null};
const capture=(at:number)=>JSON.stringify({...readCaptureDiagnostics(null,'night'),lastCallbackAt:new Date(at).toISOString()});
test('silent overnight registrations repair only when visible; fresh stationary callbacks never cause restarts',()=>{
  assert.equal(decideNativeRecovery(input).action,'restart');
  assert.equal(decideNativeRecovery({...input,visible:false}).action,'defer');
  assert.equal(decideNativeRecovery({...input,registered:false,visible:false}).action,'defer');
  assert.equal(decideNativeRecovery({...input,captureRaw:capture(now-1000)}).action,'keep');
  assert.equal(decideNativeRecovery({...input,captureRaw:capture(now-1000)}).callbackObserved,true);
  assert.equal(decideNativeRecovery({...input,startedAt:new Date(now-1000).toISOString()}).action,'keep');
  assert.equal(decideNativeRecovery({...input,startedAt:new Date(now-1000).toISOString()}).callbackObserved,false);
  assert.equal(decideNativeRecovery({...input,captureRaw:capture(now+60000)}).action,'blocked');
});

test('SQLite retains overnight attendance, ordered points and recovery budget across a fresh JS database module',async()=>{
  const h=await diagnosticSqlite();
  try {
    const attendance={id:'night-checkin',userId:'employee',companyId:'office',timestamp:'2026-12-03T16:00:00Z'};
    await h.db.createSession({id:'night',employeeId:'employee',companyId:'office',startedAt:attendance.timestamp,endedAt:null,status:'active'},attendance);
    for(const [index,capturedAt] of ['2026-12-03T18:29:00Z','2026-12-03T18:31:00Z'].entries()){
      await h.db.insertPointWithNextSequence({pointId:'midnight-'+index,sessionId:'night',latitude:23,longitude:72,accuracy:8,
        speed:1,heading:null,battery:null,mocked:false,capturedAt,syncedAt:null,routeEligible:true,rejectionReason:null});
    }
    const decision=decideNativeRecovery(input);await h.db.setState('native_recovery',JSON.stringify(decision.attempt));
    const reopened=h.reopen();
    assert.equal((await reopened.getActiveSession()).id,'night');
    assert.equal(await reopened.getState('tracking_attendance:night'),'night-checkin');
    assert.equal(JSON.parse(await reopened.getState('tracking_attendance_context:night')).timestamp,attendance.timestamp);
    assert.equal(decideNativeRecovery({...input,attemptRaw:await reopened.getState('native_recovery')}).action,'wait');
    const points=await reopened.getPendingBatch(20,'employee');
    assert.deepEqual(Array.from(points,(p:any)=>p.capturedAt),['2026-12-03T18:29:00Z','2026-12-03T18:31:00Z']);
    assert.deepEqual(Array.from(points,(p:any)=>p.sequence),[1,2]);
    assert.equal((await reopened.getPendingSessionEnds('employee')).length,0,'midnight does not complete the route');
  } finally {h.sqlite.close();}
});
test('persistent recovery budget prevents reboot/reload restart loops and fresh callbacks re-arm it',()=>{
  const first=decideNativeRecovery(input);assert.equal(first.attempt?.attempts,1);
  const secondInput={...input,attemptRaw:JSON.stringify(first.attempt)};
  assert.equal(decideNativeRecovery(secondInput).action,'wait');
  assert.equal(decideNativeRecovery({...secondInput,registered:false}).action,'wait');
  const lost = decideNativeRecovery({...secondInput, registered:false, attemptRaw:JSON.stringify({...first.attempt,registered:true})});
  assert.equal(lost.action,'start'); assert.equal(lost.attempt?.attempts,2);
  const second=decideNativeRecovery({...secondInput,now:now+300000});assert.equal(second.attempt?.attempts,2);
  const exhausted={...input,now:now+600000,attemptRaw:JSON.stringify(second.attempt)};
  assert.equal(decideNativeRecovery(exhausted).action,'blocked');
  assert.equal(decideNativeRecovery({...exhausted,registered:false}).action,'blocked');
  assert.equal(decideNativeRecovery({...exhausted,explicit:true}).action,'restart');
  assert.equal(decideNativeRecovery({...exhausted,explicit:true,visible:false}).action,'defer');
  assert.equal(decideNativeRecovery({...exhausted,captureRaw:capture(now+599000)}).action,'keep');
  assert.equal(decideNativeRecovery({...exhausted,captureRaw:capture(now+300000)}).action,'restart');
});
