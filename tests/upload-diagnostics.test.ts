import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { transformSync } from 'esbuild';
import { FieldRequestError } from '../lib/field-tracking/request-error';
import { readUploadDiagnostics, recordUploadDiagnostic, uploadFailureCode, validateUploadAcknowledgement } from '../lib/field-tracking/tracking/upload-diagnostics';

const requireModule=createRequire(import.meta.url), at='2026-12-03T03:00:00.000Z';
function harness(){
  const sqlite=new DatabaseSync(':memory:');let writes=0,failPoint=false,failDiagnostic=false;
  const adapter:any={execAsync:async(sql:string)=>sqlite.exec(sql),
    runAsync:async(sql:string,...params:any[])=>{writes++;
      if(failPoint&&sql.startsWith('UPDATE location_points')&&params.at(-1)==='p2')throw Error('second update failed');
      if(failDiagnostic&&String(params[0]).startsWith('upload_diagnostics:'))throw Error('optional metadata failed');
      return sqlite.prepare(sql).run(...params);},
    getAllAsync:async(sql:string,...params:any[])=>sqlite.prepare(sql).all(...params),getFirstAsync:async(sql:string,...params:any[])=>sqlite.prepare(sql).get(...params),
    withExclusiveTransactionAsync:async(work:any)=>{sqlite.exec('BEGIN IMMEDIATE');try{await work(adapter);sqlite.exec('COMMIT');}catch(error){sqlite.exec('ROLLBACK');throw error;}},
  };
  const module={exports:{} as any};runInNewContext(transformSync(readFileSync('lib/field-tracking/tracking/database.ts','utf8'),{loader:'ts',format:'cjs'}).code,{
    module,exports:module.exports,Date,Promise,Error,setTimeout,
    require:(name:string)=>name==='expo-sqlite'?{openDatabaseAsync:async()=>adapter}:requireModule('../lib/field-tracking/tracking/'+name),
  });
  const db=module.exports;
  return {db,sqlite,writes:()=>writes,failPoint:(value:boolean)=>{failPoint=value;},failDiagnostic:(value:boolean)=>{failDiagnostic=value;},
    create:(id='s',owner='owner')=>db.createSession({id,employeeId:owner,companyId:'workspace',startedAt:at,endedAt:null,status:'active'}),
    point:(pointId:string,sessionId='s')=>db.insertPointWithNextSequence({pointId,sessionId,latitude:23,longitude:72,accuracy:10,speed:1,heading:null,battery:null,mocked:false,capturedAt:at,syncedAt:null,routeEligible:true,rejectionReason:null}),
    read:async(id='s')=>readUploadDiagnostics(await db.getState('upload_diagnostics:'+id),id),
  };
}

test('batch acknowledgement is atomic, rejects foreign ownership and retries without double-counting points',async()=>{
  const h=harness();try{
    await h.create();await h.point('p1');await h.point('p2');
    await h.db.recordSessionUploadDiagnostic('s','owner',{kind:'attempt',at});
    h.failPoint(true);await assert.rejects(h.db.acknowledgeUploadBatch('s',['p1'],[{pointId:'p2',reason:'sequence_conflict'}],at),/second update/);
    assert.equal((await h.db.getPendingBatch(10,'owner')).length,2);assert.equal((await h.read())!.acknowledgedBatches,0);
    h.failPoint(false);const result=await h.db.acknowledgeUploadBatch('s',['p1'],[{pointId:'p2',reason:'sequence_conflict'}],at);
    assert.equal(result.accepted,1);assert.equal(result.rejected,1);assert.equal((await h.db.getPendingBatch(10,'owner')).length,0);
    assert.equal((await h.db.getLastPoint('s')).capturedAt,at);assert.equal((await h.db.getLastPoint('s')).rejectionReason,'server_sequence_conflict');
    const retry=await h.db.acknowledgeUploadBatch('s',['p1'],[{pointId:'p2',reason:'sequence_conflict'}],at);
    assert.equal(retry.accepted,0);assert.equal(retry.rejected,0);
    assert.equal((await h.read())!.acceptedPoints,1);assert.equal((await h.read())!.rejectedPoints,1);
    await h.create('other','another');await h.point('foreign','other');
    await assert.rejects(h.db.acknowledgeUploadBatch('s',['p1','foreign'],[],at),/invalid_server_acknowledgement/);
    assert.equal((await h.db.getPendingBatch(10,'another')).length,1);
    await assert.rejects(h.db.acknowledgeUploadBatch('s',['p1'],[{pointId:'p1',reason:'invalid'}],at),/invalid_server_acknowledgement/);
  }finally{h.sqlite.close();}
});

test('upload diagnostics cannot block committed queue acknowledgements when optional storage fails',async()=>{
  const h=harness();try{
    await h.create();await h.point('p1');h.failDiagnostic(true);
    const result=await h.db.acknowledgeUploadBatch('s',['p1'],[],at);
    assert.equal(result.accepted,1);assert.equal(await h.db.countPending('owner'),0);assert.equal(await h.read(),null);
  }finally{h.sqlite.close();}
});

test('scoped upload history persists after checkout and rotation; reads expose only matching capture owner',async()=>{
  const h=harness();try{
    await h.create();await h.point('p1');
    const {readCaptureDiagnostics}=await import('../lib/field-tracking/tracking/capture-diagnostics');
    await h.db.setState('capture_diagnostics',JSON.stringify(readCaptureDiagnostics(null,'s')));
    await h.db.completeActiveSession(at,'owner');await h.create('next','another');
    await assert.rejects(h.db.recordSessionUploadDiagnostic('s','another',{kind:'attempt',at}),/owner_mismatch/);
    await h.db.recordSessionUploadDiagnostic('s','owner',{kind:'attempt',at});
    await h.db.recordSessionUploadDiagnostic('s','owner',{kind:'failed',at,code:'server_error'});
    await h.db.acknowledgeUploadBatch('s',['p1'],[],at);
    const summary=await h.db.getLatestCaptureArchive('owner');
    assert.equal(summary.upload.sessionId,'s');assert.equal(summary.upload.lastOutcome,'acknowledged');assert.equal(summary.upload.failures,1);
    assert.equal(await h.db.getLatestCaptureArchive('another'),null);
  }finally{h.sqlite.close();}
});

test('upload metadata is bounded and offline repeats are coalesced without touching queued points',async()=>{
  const h=harness();try{
    await h.create();await h.point('p1');await h.db.recordSessionUploadDiagnostic('s','owner',{kind:'offline',at});
    const before=h.writes();await h.db.recordSessionUploadDiagnostic('s','owner',{kind:'offline',at:'2026-12-03T03:00:10.000Z'});
    assert.equal(h.writes(),before);assert.equal((await h.read())!.offlineObservations,1);
    await h.db.recordSessionUploadDiagnostic('s','owner',{kind:'offline',at:'2026-12-03T03:01:01.000Z'});assert.equal((await h.read())!.offlineObservations,2);
    for(let i=0;i<35;i++){await h.create('s'+i);await h.db.recordSessionUploadDiagnostic('s'+i,'owner',{kind:'attempt',at});}
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM app_state WHERE key GLOB 'upload_diagnostics:*'").get()!.n,32);
    assert.equal(await h.db.countPending('owner'),1);
  }finally{h.sqlite.close();}
});

test('upload diagnostics sanitize error categories, survive retries and reject malformed persisted state',()=>{
  assert.equal(uploadFailureCode(new FieldRequestError('secret token',503)),'server_error');
  assert.equal(uploadFailureCode(new Error('private route and credentials')),'upload_failed');
  assert.equal(uploadFailureCode(new Error('private sqlite'),true),'local_ack_failed');
  let value=recordUploadDiagnostic(null,'s',{kind:'attempt',at});
  value=recordUploadDiagnostic(JSON.stringify(value),'s',{kind:'failed',at,code:'server_error'});
  value=recordUploadDiagnostic(JSON.stringify(value),'s',{kind:'attempt',at});
  value=recordUploadDiagnostic(JSON.stringify(value),'s',{kind:'acknowledged',at,committedAt:at,accepted:2,rejected:1});
  assert.equal(value.attempts,2);assert.equal(value.failures,1);assert.equal(value.acceptedPoints,2);assert.equal(value.lastFailureCode,'server_error');
  const raw=JSON.stringify({...value,secret:'private',latitude:23,lastFailureCode:'secret token'});
  const clean=readUploadDiagnostics(raw,'s');assert.equal(clean!.lastFailureCode,null);assert.doesNotMatch(JSON.stringify(clean),/secret|latitude|private/);
  assert.equal(readUploadDiagnostics(raw,'another'),null);assert.equal(readUploadDiagnostics('{','s'),null);
  assert.equal(readUploadDiagnostics(JSON.stringify({...value,attempts:-1}),'s'),null);
});

test('valid partial acknowledgement preserves omitted points and sanitizes unrecognized server rejection text',()=>{
  const receipt=validateUploadAcknowledgement({accepted:[{pointId:'p1'}],rejected:[{pointId:'p2',reason:'private arbitrary reason'}],committedAt:at},['p1','p2','p3']);
  assert.deepEqual(receipt.accepted,['p1']);assert.deepEqual(receipt.rejected,[{pointId:'p2',reason:'rejected'}]);
});
