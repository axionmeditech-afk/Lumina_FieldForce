import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { captureEvidenceHealth } from '../lib/field-tracking/tracking/capture-health';
import { readCaptureDiagnostics } from '../lib/field-tracking/tracking/capture-diagnostics';

// Execute the actual attendance health effect without its unrelated native UI.
async function inspect(options:{active?:boolean;freshShift?:boolean;freshCallback?:boolean;enabled?:boolean}={}) {
  const source=readFileSync('app/(tabs)/attendance.tsx','utf8').replace(/\r\n/g,'\n');
  const start=source.indexOf('  useEffect(() => {\n    if (!checkedInState');
  const end=source.indexOf('  const activeUserId',start);assert(start>0&&end>start);
  const now=Date.now(), diag=readCaptureDiagnostics(null,'session');
  if(options.freshCallback){diag.lastCallbackAt=new Date(now-1000).toISOString();diag.lastAcceptedAt=diag.lastCallbackAt;}
  let failure:string|null|undefined,reads=0,intervals=0,cleanup:(()=>void)|undefined;
  runInNewContext(transformSync(source.slice(start,end),{loader:'ts',format:'cjs'}).code,{
    Date,Promise,console,checkedInState:true,isFocused:true,appActive:options.active!==false,user:{id:'employee'},trackingRetrying:false,
    attendanceSubmissionInProgressRef:{current:false},readCaptureDiagnostics,captureEvidenceHealth,fieldTrackingConfig:{trackingGapCriticalMs:300000},
    getActiveTrackingSession:async()=>({id:'session',startedAt:new Date(now-(options.freshShift?1000:3600000)).toISOString()}),
    getTrackingState:async(key:string)=>{reads++;return key.startsWith('tracking_policy:')?(options.enabled===false?'0':'1'):key==='capture_diagnostics'?JSON.stringify(diag):key==='tracking_runtime_state'?'tracking':null;},
    setTrackingStartError:(value:string|null)=>{failure=value;},
    useEffect:(work:()=>void|(()=>void))=>{cleanup=work()||undefined;},
    setInterval:()=>{intervals++;return 1;},clearInterval:()=>{intervals--;},
  });
  await new Promise(resolve=>setImmediate(resolve));
  const result={failure,reads,intervals};cleanup?.();return result;
}

test('attendance exposes retry when a long-running registered session has no callback evidence',async()=>{
  const result=await inspect();assert.match(result.failure||'',/callback/);
});

test('attendance lets a new tracker receive its first callback and clears warning after real evidence',async()=>{
  assert.equal((await inspect({freshShift:true})).failure,null);
  assert.equal((await inspect({freshCallback:true})).failure,null);
  assert.equal((await inspect({enabled:false})).failure,null);
});

test('attendance health polling does no storage reads or scheduling while app is backgrounded',async()=>{
  const result=await inspect({active:false});assert.equal(result.reads,0);assert.equal(result.intervals,0);
});
