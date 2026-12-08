import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

test('push transport sends provider expiration and never transmits an already expired reminder',async()=>{
  const requests:any[]=[];
  const module={ exports:{} as any };
  const now=Date.parse('2026-12-02T10:00:00Z');
  class Clock extends Date { static now(){ return now; } }
  runInNewContext(transformSync(readFileSync('server/services/push-notifications.ts','utf8'),{ loader:'ts',format:'cjs' }).code,{
    module,exports:module.exports,Date:Clock,AbortController,setTimeout,clearTimeout,process:{ env:{} },console,
    require:(name:string)=>{ if(name==='./supervisor-push-scope')return {authorizedSupervisorRegistrations:async()=>{throw Error('Unexpected supervisor lookup');}}; assert.equal(name,'./push-receipts'); return { ensurePushReceiptTable:async()=>{},recordPushTickets:async()=>{} }; },
    fetch:async(_url:string,options:any)=>{ requests.push(JSON.parse(options.body)); return { ok:true,json:async()=>({ data:[{ status:'ok' }] }) }; },
  });
  const pool={ execute:async(sql:string)=>sql.startsWith('SELECT push_token') ? [[{ push_token:'ExpoPushToken[fixture123]' }]] : [{}] };
  const expiry=Math.floor(now/1000)+600;
  const payload={ title:'Checkout pending',body:'Fixture',categoryId:'ATTENDANCE_CHECKOUT_CATEGORY',expiration:expiry };
  const result=await module.exports.sendPushToUsers(pool,{ userIds:['51'],payload });
  assert.equal(result.delivered,1); assert.equal(requests[0][0].expiration,expiry); assert.equal(requests[0][0].categoryId,payload.categoryId);
  await module.exports.sendPushToUsers(pool,{ userIds:['51'],payload:{ ...payload,expiration:Math.floor(now/1000) } });
  assert.equal(requests.length,1);
});

test('receipt persistence failure cannot reclassify an accepted ticket as a failed send',async()=>{
  let sends=0,stores=0; const module={ exports:{} as any };
  runInNewContext(transformSync(readFileSync('server/services/push-notifications.ts','utf8'),{ loader:'ts',format:'cjs' }).code,{
    module,exports:module.exports,AbortController,setTimeout,clearTimeout,process:{ env:{} },console:{ warn:()=>{} },
    require:(name:string)=>{ if(name==='./supervisor-push-scope')return {authorizedSupervisorRegistrations:async()=>{throw Error('Unexpected supervisor lookup');}}; assert.equal(name,'./push-receipts'); return { ensurePushReceiptTable:async()=>{},recordPushTickets:async()=>{ stores++; throw Error('fixture store outage'); } }; },
    fetch:async()=>{ sends++; return { ok:true,json:async()=>({ data:[{ status:'ok',id:'fixture-ticket' }] }) }; },
  });
  const pool={ execute:async(sql:string)=>sql.startsWith('SELECT push_token') ? [[{ push_token:'ExpoPushToken[fixture123]' }]] : [{}] };
  const result=await module.exports.sendPushToUsers(pool,{ userIds:['51'],payload:{ title:'Fixture',body:'Fixture' } });
  assert.equal(result.delivered,1); assert.equal(result.failed,0); assert.equal(sends,1); assert.equal(stores,1);
});
