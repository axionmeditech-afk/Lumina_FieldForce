import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyLocation } from '../lib/field-tracking/tracking/filter';
import { deriveAdaptiveSamplingDecision } from '../lib/field-tracking/tracking/adaptive-sampling';
import { readCaptureDiagnostics, recordCaptureDiagnostic, recordNativeDelivery } from '../lib/field-tracking/tracking/capture-diagnostics';
import type { RoutePoint } from '../lib/field-tracking/types';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

function captureHarness(failProfile=false, failInsert=false, initialPoint?: RoutePoint) {
  const states=new Map<string,string>(), points:any[]=[];
  if (initialPoint) points.push(initialPoint);
  const module={exports:{} as any};
  runInNewContext(transformSync(readFileSync('lib/field-tracking/tracking/capture.ts','utf8'),{loader:'ts',format:'cjs'}).code,{
    module,exports:module.exports,Date,Error,Promise,
    require:(name:string)=>name==='expo-crypto'?{randomUUID:()=>`point-${points.length}`}
      :name==='./filter'?{classifyLocation}
        :name==='./adaptive-sampling'?{deriveAdaptiveSamplingDecision:initialPoint ? deriveAdaptiveSamplingDecision : ()=>({profile:'moving',retain:true})}
          :name==='./capture-diagnostics'?{readCaptureDiagnostics,recordCaptureDiagnostic,recordNativeDelivery}
            :{getActiveSession:async()=>({id:'s'}),getLastEligiblePoint:async()=>initialPoint ? points.findLast(p=>p.routeEligible) : null,getLastPoint:async()=>initialPoint ? points.at(-1) : null,
              getState:async(key:string)=>states.get(key)||null,setState:async(key:string,value:string)=>{
                if(failProfile&&key==='tracking_sampling_profile')throw Error('profile metadata unavailable');states.set(key,value);},
              setActiveSessionStates:async(id:string,values:Record<string,string>)=>{if(id!=='s')return false;for(const [key,value] of Object.entries(values)){if(failProfile&&key==='tracking_sampling_profile')throw Error('profile metadata unavailable');states.set(key,value);}return true;},
              insertPointWithNextSequence:async(point:any)=>{if(failInsert)throw Error('queue unavailable');const stored={...point,sequence:points.length+1};points.push(stored);return stored;},},
  });
  return {api:module.exports,points,states};
}

test('optional sampling metadata cannot prevent a usable fix from reaching the durable queue',async()=>{
  const h=captureHarness(true);
  const result=await h.api.persistFieldLocation(fix({},Date.now()),'background');
  assert.equal(h.points.length,1);assert.equal(result.pointId,h.points[0].pointId);
});

test('a failing UI subscriber cannot report a committed point as failed or block other subscribers',async()=>{
  const h=captureHarness();let notified=0;
  h.api.subscribeToCapturedPoints(()=>{throw Error('subscriber render failure');});
  h.api.subscribeToCapturedPoints(()=>{notified++;});
  await h.api.persistFieldLocation(fix({},Date.now()),'background');
  await h.api.persistFieldLocation(fix({},Date.now()+1),'background');
  assert.equal(h.points.length,2);assert.equal(notified,2);
});

test('durable queue failure still rejects capture and records a storage failure',async()=>{
  const h=captureHarness(false,true);
  await assert.rejects(h.api.persistFieldLocation(fix({},Date.now()),'background'),/queue unavailable/);
  assert.equal(h.points.length,0);
  assert.equal(readCaptureDiagnostics(h.states.get('capture_diagnostics')||null,'s').storageFailures,1);
});

test('capture rejects a deferred batch bound to another session without queue or diagnostic writes',async()=>{
  const h=captureHarness();
  assert.equal(await h.api.persistFieldLocation(fix({},Date.now()),'background','previous'),null);
  assert.equal(h.points.length,0);assert.equal(h.states.size,0);
  assert.ok(await h.api.persistFieldLocation(fix({},Date.now()),'background','s'));
});

test('deferred fixes retain the original delivery time instead of making processing time look like a callback',async()=>{
  const h=captureHarness();const receivedAt=Date.now()-600000;
  await h.api.recordFieldLocationDelivery('s',receivedAt);
  for(let i=0;i<3;i++)await h.api.persistFieldLocation(fix({},receivedAt-10000+i*1000),'background','s',receivedAt);
  const value:any=readCaptureDiagnostics(h.states.get('capture_diagnostics')||null,'s');
  assert.equal(value.lastCallbackAt,new Date(receivedAt).toISOString());
  assert.equal(value.deliveryCount,1);assert.equal(value.callbacks,3);assert.equal(value.receivedFixes,3);
  assert.equal(h.points[0].capturedAt,new Date(receivedAt-10000).toISOString());
});

test('interleaved old batch processing cannot replace a newer delivery timestamp or count',async()=>{
  const h=captureHarness(),receivedAt=Date.now()-20000;
  await h.api.recordFieldLocationDelivery('s',receivedAt);
  await h.api.recordFieldLocationDelivery('s',receivedAt+10000);
  await h.api.persistFieldLocation(fix({},receivedAt-1000),'background','s',receivedAt);
  const value=readCaptureDiagnostics(h.states.get('capture_diagnostics')||null,'s');
  assert.equal(value.deliveryCount,2);assert.equal(value.lastCallbackAt,new Date(receivedAt+10000).toISOString());
  await h.api.recordFieldLocationDelivery('other',Date.now());
  assert.deepEqual(readCaptureDiagnostics(h.states.get('capture_diagnostics')||null,'s'),value);
});

test('legacy native-fix counts are not relabelled as measured deliveries',()=>{
  const legacy:any={...readCaptureDiagnostics(null,'s'),callbacks:90,receivedFixes:90};
  delete legacy.deliveryCount;delete legacy.deliveryCountingSince;
  const restored=readCaptureDiagnostics(JSON.stringify(legacy),'s');
  assert.equal(restored.deliveryCount,null);assert.equal(restored.callbacks,90);
  const updated=recordNativeDelivery(restored,Date.now());
  assert.equal(updated.deliveryCount,1);assert.equal(updated.callbacks,90);assert.ok(updated.deliveryCountingSince);
  assert.equal(updated.lastAcceptedAt,null,'an empty delivery does not invent a usable fix');
});

const fix = (overrides: Record<string, unknown> = {}, timestamp = Date.parse('2026-12-01T06:00:05Z')): any => ({
  timestamp, mocked: false,
  coords: { latitude: 23.02, longitude: 72.57, accuracy: 10, speed: 2, heading: 0, ...overrides },
});
const previous: RoutePoint = {
  pointId: 'p', sessionId: 's', sequence: 1, latitude: 23.02, longitude: 72.57,
  accuracy: 10, speed: 0, heading: 0, battery: null, mocked: false,
  capturedAt: '2026-12-01T06:00:00Z', syncedAt: null, routeEligible: true, rejectionReason: null,
};

test('first fix cannot bypass timestamp, accuracy or mock validation', () => {
  for (const timestamp of [NaN, Infinity, 0, -1, 9e15]) {
    assert.equal(classifyLocation(fix({}, timestamp), null).rejectionReason, 'invalid_timestamp');
  }
  for (const accuracy of [0, -10]) {
    assert.equal(classifyLocation(fix({ accuracy }), null).rejectionReason, 'invalid_accuracy');
  }
  assert.equal(classifyLocation(fix({ accuracy: NaN }), null).rejectionReason, 'missing_accuracy');
  assert.equal(classifyLocation({ ...fix(), mocked: true }, null).rejectionReason, 'mock_location');
});

test('offline timestamps are retained while duplicate, out-of-order and impossible jumps are rejected', () => {
  assert.equal(classifyLocation(fix({ latitude: 23.0201 }), previous).routeEligible, true);
  assert.equal(classifyLocation(fix({}, Date.parse(previous.capturedAt)), previous).rejectionReason, 'out_of_order_timestamp');
  assert.equal(classifyLocation(fix({}, Date.parse(previous.capturedAt) - 1), previous).rejectionReason, 'out_of_order_timestamp');
  assert.equal(classifyLocation(fix({ latitude: 24 }), previous).rejectionReason, 'impossible_jump');
  assert.equal(classifyLocation(fix({ accuracy: 140 }), previous).rejectionReason, 'weak_accuracy');
});

test('capture diagnostics distinguish callbacks, filtering, coalescing, durable points and write failure without coordinates', () => {
  let state = readCaptureDiagnostics(null, 's');
  const event = { callbackAt: Date.parse('2026-12-01T07:00:00Z'), fixAt: Date.parse(previous.capturedAt), accuracy: 10, rejectionReason: null };
  state = recordCaptureDiagnostic(state, { ...event, outcome: 'stored' });
  state = recordCaptureDiagnostic(state, { ...event, outcome: 'coalesced', rejectionReason: 'stationary_noise' });
  state = recordCaptureDiagnostic(state, { ...event, outcome: 'stored', rejectionReason: 'weak_accuracy', accuracy: 140 });
  state = recordCaptureDiagnostic(state, { ...event, outcome: 'storage_failed' });
  assert.deepEqual([state.callbacks, state.stored, state.accepted, state.rejected, state.coalesced, state.storageFailures], [4, 2, 1, 2, 1, 1]);
  assert.equal(state.lastCallbackAt, '2026-12-01T07:00:00.000Z');
  assert.equal(state.lastAcceptedAt, '2026-12-01T06:00:00.000Z');
  assert.equal(state.lastRejectedReason, 'weak_accuracy');
  assert.equal(state.lastRejectedAccuracy, 140);
  assert.equal('latitude' in state, false);
  assert.equal('longitude' in state, false);
  assert.deepEqual(readCaptureDiagnostics(JSON.stringify(state), 'other-session'), readCaptureDiagnostics(null, 'other-session'));
  assert.deepEqual(readCaptureDiagnostics('invalid json', 's'), readCaptureDiagnostics(null, 's'));
});

test('diagnostic storage stays constant size over a full shift and excludes arbitrary payload fields', () => {
  let state = readCaptureDiagnostics(null, 's');
  for (let i = 0; i < 8640; i++) {
    state = recordCaptureDiagnostic(state, { callbackAt: 1_796_100_000_000 + i * 5000, fixAt: 1_796_100_000_000 + i * 5000,
      accuracy: 10, rejectionReason: null, outcome: 'stored' });
  }
  assert.equal(state.callbacks, 8640);
  assert.ok(JSON.stringify(state).length < 1000);
  const safe = readCaptureDiagnostics(JSON.stringify({ ...state, coordinates: [23, 72], token: 'secret' }), 's');
  assert.equal('coordinates' in safe, false);
  assert.equal('token' in safe, false);
});

test('legacy diagnostic records remain readable without inventing an unresolved storage failure', () => {
  const legacy: any = { ...readCaptureDiagnostics(null, 's'), callbacks: 2, storageFailures: 1 };
  delete legacy.lastStorageOutcome;
  const restored = readCaptureDiagnostics(JSON.stringify(legacy), 's');
  assert.equal(restored.callbacks, 2); assert.equal(restored.storageFailures, 1);
  assert.equal(restored.lastStorageOutcome, null);
  assert.equal(readCaptureDiagnostics(JSON.stringify({ ...legacy, lastStorageOutcome: 'failed' }), 's').lastStorageOutcome, 'failed');
});

test('future-dated fix is rejected and legacy future anchor does not poison recovery', () => {
  const now = Date.parse('2026-12-01T06:00:05Z');
  assert.equal(classifyLocation(fix({}, now + 10 * 60_000), null, now).rejectionReason, 'future_timestamp');
  assert.equal(classifyLocation(fix(), { ...previous, capturedAt: '2030-01-01T00:00:00Z' }, now).routeEligible, true);
});

test('actual capture resumes durable stationary anchors after a future legacy point without rewriting history', async () => {
  const future = { ...previous, capturedAt: '2030-01-01T00:00:00Z' };
  const h = captureHarness(false, false, future);
  const timestamp = Date.now();
  const saved = await h.api.persistFieldLocation(fix({ speed: 0 }, timestamp), 'background');
  assert.ok(saved); assert.equal(saved.routeEligible, true);
  assert.equal(saved.capturedAt, new Date(timestamp).toISOString());
  assert.equal(h.points[0], future);
  assert.equal(await h.api.persistFieldLocation(fix({ speed: 0 }, timestamp + 5_000), 'background'), null);
  assert.equal(h.points.length, 2, 'normal stationary coalescing resumes after recovery');
});

test('attendance action fixes do not claim a native callback arrived', () => {
  const state = recordCaptureDiagnostic(readCaptureDiagnostics(null, 's'), {
    source: 'action', callbackAt: 1_796_100_000_000, fixAt: 1_796_100_000_000,
    accuracy: 10, rejectionReason: null, outcome: 'stored',
  });
  assert.equal(state.receivedFixes, 1);
  assert.equal(state.callbacks, 0);
  assert.equal(state.deliveryCount, 0);
  assert.equal(state.lastCallbackAt, null);
  assert.equal(state.accepted, 1);
});
