import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import test from 'node:test';
import { transformSync } from 'esbuild';
import { readCaptureDiagnostics } from '../lib/field-tracking/tracking/capture-diagnostics';

const requireModule=createRequire(import.meta.url);
function harness(){
  const sqlite=new DatabaseSync(':memory:');let writes=0,failArchive=false,failBinding=false;
  const adapter:any={
    execAsync:async(sql:string)=>sqlite.exec(sql),
    runAsync:async(sql:string,...params:any[])=>{writes++;if(failArchive&&String(params[0]).startsWith('capture_archive:'))throw Error('diagnostic write failed');if(failBinding&&String(params[0]).startsWith('tracking_attendance_context:'))throw Error('binding failed');return sqlite.prepare(sql).run(...params);},
    getAllAsync:async(sql:string,...params:any[])=>sqlite.prepare(sql).all(...params),
    getFirstAsync:async(sql:string,...params:any[])=>sqlite.prepare(sql).get(...params),
    withExclusiveTransactionAsync:async(work:any)=>{sqlite.exec('BEGIN IMMEDIATE');try{await work(adapter);sqlite.exec('COMMIT');}catch(error){sqlite.exec('ROLLBACK');throw error;}},
  };
  const module={exports:{} as any};
  runInNewContext(transformSync(readFileSync('lib/field-tracking/tracking/database.ts','utf8'),{loader:'ts',format:'cjs'}).code,{
    module,exports:module.exports,Date,Promise,Error,setTimeout,
    require:(name:string)=>name==='expo-sqlite'?{openDatabaseAsync:async()=>adapter}:requireModule('../lib/field-tracking/tracking/'+name),
  });
  const db=module.exports;
  const create=(id:string,owner='employee')=>db.createSession({id,employeeId:owner,companyId:'office',startedAt:'2026-12-02T15:30:00.000Z',endedAt:null,status:'active'});
  const diagnostics=(id:string)=>({...readCaptureDiagnostics(null,id),receivedFixes:4,callbacks:4,stored:2,accepted:1,rejected:2,
    storageFailures:1,lastStorageOutcome:'failed',lastCallbackAt:'2026-12-03T00:30:00.000Z',lastRejectedReason:'weak_accuracy',lastRejectedAccuracy:120});
  return {sqlite,db,create,diagnostics,writes:()=>writes,failArchive:(value:boolean)=>{failArchive=value;},failBinding:()=>{failBinding=true;}};
}

test('completed capture evidence survives next shift, stays owner-scoped and contains no route or arbitrary error payload',async()=>{
  const h=harness();try{
    await h.create('night');
    await h.db.setActiveSessionStates('night',{capture_diagnostics:JSON.stringify({...h.diagnostics('night'),latitude:23,token:'secret',lastRejectedReason:'secret private payload'})});
    await h.db.completeActiveSession('2026-12-03T00:40:00.000Z','employee');
    await h.create('next');
    assert.equal(await h.db.getState('capture_diagnostics'),'');
    const retained=await h.db.getLatestCaptureArchive('employee');
    assert.equal(retained.sessionId,'night');assert.equal(retained.capture.storageFailures,1);assert.equal(retained.capture.stored,2);
    assert.equal(retained.capture.lastCallbackAt,'2026-12-03T00:30:00.000Z');
    assert.equal(retained.capture.lastRejectedReason,'other');
    assert.doesNotMatch(JSON.stringify(retained),/secret|latitude|token/);
    assert.equal(await h.db.getLatestCaptureArchive('another'),null);
    await assert.rejects(h.db.getLatestCaptureArchive(''),/owner_required/);
    assert.equal(await h.db.setActiveSessionStates('night',{capture_diagnostics:JSON.stringify(h.diagnostics('next'))}),false);
    assert.equal((await h.db.getLatestCaptureArchive('employee')).capture.stored,2);
  }finally{h.sqlite.close();}
});

test('rotation archives only matching evidence and caps retained summaries without touching route data',async()=>{
  const h=harness();try{
    for(let i=0;i<35;i++){
      await h.create('shift-'+i);
      await h.db.setActiveSessionStates('shift-'+i,{capture_diagnostics:JSON.stringify(h.diagnostics('shift-'+i))});
    }
    await h.create('replacement');
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM app_state WHERE key GLOB 'capture_archive:*'").get()!.n,32);
    assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS n FROM tracking_sessions').get()!.n,36);
    assert.equal((await h.db.getLatestCaptureArchive('employee')).sessionId,'shift-34');
    await h.db.setState('capture_diagnostics',JSON.stringify(h.diagnostics('different-session')));
    await h.db.completeActiveSession('2026-12-03T00:40:00.000Z','employee');
    assert.equal((await h.db.getLatestCaptureArchive('employee')).sessionId,'shift-34');
  }finally{h.sqlite.close();}
});

test('optional archival failure cannot block checkout or new shift and does not overwrite older evidence',async()=>{
  const h=harness();try{
    await h.create('first');await h.db.setState('capture_diagnostics',JSON.stringify(h.diagnostics('first')));
    await h.db.completeActiveSession('2026-12-03T00:40:00.000Z','employee');
    h.failArchive(true);await h.create('second');await h.db.setState('capture_diagnostics',JSON.stringify(h.diagnostics('second')));
    await h.create('third');await h.db.setState('capture_diagnostics',JSON.stringify(h.diagnostics('third')));
    await h.db.completeActiveSession('2026-12-03T00:50:00.000Z','employee');
    assert.equal(await h.db.getActiveSession(),null);
    assert.equal((await h.db.getPendingSessionEnds('employee')).length,2);
    assert.equal((await h.db.getLatestCaptureArchive('employee')).sessionId,'first');
  }finally{h.sqlite.close();}
});

test('current capture updates add no archival writes and reads do not mutate retained evidence',async()=>{
  const h=harness();try{
    await h.create('first');const before=h.writes();
    await h.db.setActiveSessionStates('first',{capture_diagnostics:JSON.stringify(h.diagnostics('first'))});
    assert.equal(h.writes()-before,1,'capture keeps its single existing metadata write');
    await h.db.completeActiveSession('2026-12-03T00:40:00.000Z','employee');
    const after=h.writes();await h.db.getLatestCaptureArchive('employee');assert.equal(h.writes(),after);
  }finally{h.sqlite.close();}
});

test('failed replacement rolls back provisional archive and keeps the active capture state intact',async()=>{
  const h=harness();try{
    await h.create('first');const raw=JSON.stringify(h.diagnostics('first'));await h.db.setState('capture_diagnostics',raw);
    h.failBinding();
    await assert.rejects(h.db.createSession({id:'next',employeeId:'employee',companyId:'office',startedAt:isoNow(),endedAt:null,status:'active'},
      {id:'checkin',userId:'employee',companyId:'office',timestamp:isoNow()}),/binding failed/);
    assert.equal((await h.db.getActiveSession()).id,'first');assert.equal(await h.db.getState('capture_diagnostics'),raw);
    assert.equal(await h.db.getState('capture_archive:first'),null);assert.equal(await h.db.getLatestCaptureArchive('employee'),null);
  }finally{h.sqlite.close();}
});
function isoNow(){return new Date().toISOString();}

test('a malformed newest archive does not hide older valid evidence or expose its arbitrary payload',async()=>{
  const h=harness();try{
    await h.create('first');await h.db.setState('capture_diagnostics',JSON.stringify(h.diagnostics('first')));await h.create('next');
    await h.db.completeActiveSession(isoNow(),'employee');
    await h.db.setState('capture_archive:next','{"sessionId":"next","secret":"private"}');
    assert.equal((await h.db.getLatestCaptureArchive('employee')).sessionId,'first');
    await h.db.setState('capture_archive:first','not JSON');assert.equal(await h.db.getLatestCaptureArchive('employee'),null);
  }finally{h.sqlite.close();}
});
