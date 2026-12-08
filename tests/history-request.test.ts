import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { FieldRequestError } from '../lib/field-tracking/request-error';

type Reply = number | 'stall' | 'body-stall' | 'invalid' | 'network';
function harness(replies: Reply[]) {
  let now=0, current=true;
  const calls:{url:string;method:string;signal:AbortSignal}[]=[], budgets:number[]=[];
  class Clock extends Date { static now(){return now;} }
  const module={exports:{} as any};
  runInNewContext(transformSync(readFileSync('lib/field-tracking/admin/history-request.ts','utf8'),{loader:'ts',format:'cjs'}).code,{
    module,exports:module.exports,Date:Clock,Error,Promise,AbortController,
    require:()=>({FieldRequestError}),
    setTimeout:(work:()=>void,ms:number)=>{budgets.push(ms);return setImmediate(()=>{now+=ms;work();});},clearTimeout:clearImmediate,
    fetch:async(url:string,options:any)=>{
      calls.push({url,method:options.method,signal:options.signal});
      const reply=replies.shift()??200;
      if(reply==='network')throw Error('secret endpoint details');
      if(reply==='stall')return new Promise(()=>{});
      if(reply==='body-stall')return {ok:true,status:200,json:()=>new Promise(()=>{})};
      if(reply==='invalid')return {ok:true,status:200,json:async()=>{throw Error('private HTML');}};
      return {ok:reply===200,status:reply,json:async()=>reply===200?{items:[]}:{message:'private body',code:'HISTORY_CHANGED'}};
    },
  });
  const read=module.exports.createHistoryReader(['https://first.invalid/api/','https://second.invalid/api'],()=>current);
  return {read,calls,budgets,elapsed:()=>now,invalidate:()=>{current=false;}};
}

test('admin GET failover reserves time for a second host after stalled fetch or body',async()=>{
  for(const reply of ['stall','body-stall'] as const){
    const h=harness([reply,200]);
    await h.read('https://first.invalid/api/users','fixture',8000);
    assert.equal(h.calls.length,2);assert.equal(h.elapsed(),4000);
    assert.deepEqual(h.budgets,[4000,4000]);assert.equal(h.calls[0].signal.aborted,true);
    assert.equal(h.calls[1].url,'https://second.invalid/api/users');
    assert(h.calls.every(call=>call.method==='GET'));
    await h.read('https://first.invalid/api/field-tracking/employees','fixture');
    assert.equal(h.calls[2].url,'https://second.invalid/api/field-tracking/employees');
  }
});

test('all-host stall remains within one deadline',async()=>{
  const h=harness(['stall','body-stall']);
  await assert.rejects(h.read('https://first.invalid/api/users','fixture',8000),/timed out/);
  assert.equal(h.elapsed(),8000);assert(h.calls.every(call=>call.signal.aborted));
});

test('auth, scope and history-cursor rejections are not retried on another host',async()=>{
  for(const status of [401,403,404,409]){
    const h=harness([status,200]);
    await assert.rejects(h.read('https://first.invalid/api/users','fixture'),(error:any)=>{
      assert(error instanceof FieldRequestError);assert.equal(error.status,status);
      assert('code' in error);
      assert.equal(error.code,'HISTORY_CHANGED');assert.doesNotMatch(error.message,/private/);return true;
    });
    assert.equal(h.calls.length,1);
  }
});

test('transient HTTP and malformed responses may recover without exposing response text',async()=>{
  for(const reply of [408,429,502,'invalid','network'] as const){
    const h=harness([reply,200]);await h.read('https://first.invalid/api/users','fixture');
    assert.equal(h.calls.length,2);
  }
  const h=harness(['network','network']);
  await assert.rejects(h.read('https://first.invalid/api/users','fixture'),error=>error instanceof Error&&!/secret/.test(error.message));
});

test('credentials never go to an unconfigured URL or a replaced selection fallback',async()=>{
  const h=harness(['stall',200]);
  await assert.rejects(h.read('https://first.invalid.evil/api/users','fixture'),/configured backend/);
  assert.equal(h.calls.length,0);
  const pending=h.read('https://first.invalid/api/users','fixture');h.invalidate();
  await assert.rejects(pending,/selection changed/);assert.equal(h.calls.length,1);
});
