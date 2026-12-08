import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {transformSync} from 'esbuild';
import {hasSupervisorRole} from '../server/services/supervisor-push-scope';

test('supervisor push requires a current active role, never a matching job substring',()=>{
  for(const job of ['admin','HR','human resources','manager'])assert(hasSupervisorRole({job,statut:1,admin:0}));
  for(const row of [{job:'employee',statut:1},{job:'salesperson',statut:1},{job:'assistant to manager',statut:1},{job:'admin',statut:0},null])assert.equal(hasSupervisorRole(row),false);
});
test('supervisor transport scopes each batch before handing tokens to the provider and records only authorized registrations',async()=>{
  const sends:any[]=[],stored:any[]=[];let checks=0,offline=false;
  const rows=[{push_token:'ExpoPushToken[allowed]',user_id:'51',device_id:'a',last_seen_at:'2026-01-01'},
    {push_token:'ExpoPushToken[revoked]',user_id:'52',device_id:'b',last_seen_at:'2026-01-01'}];
  const module={exports:{} as any};
  runInNewContext(transformSync(readFileSync('server/services/push-notifications.ts','utf8'),{loader:'ts',format:'cjs'}).code,{
    module,exports:module.exports,AbortController,setTimeout,clearTimeout,process:{env:{}},console,
    require:(name:string)=>{
      if(name==='./push-receipts')return {ensurePushReceiptTable:async()=>{},recordPushTickets:async(_pool:any,tokens:any,registrations:any)=>stored.push({tokens,registrations})};
      assert.equal(name,'./supervisor-push-scope');return {authorizedSupervisorRegistrations:async(_pool:any,company:string,expected:any[])=>{
        checks++;assert.equal(company,'office');assert.equal(expected.length,2);if(offline)throw Error('database offline: private token and SQL');return [expected[0]];
      }};
    },
    fetch:async(_url:string,options:any)=>{sends.push(JSON.parse(options.body));return {ok:true,json:async()=>({data:[{status:'ok',id:'test-ticket'}]})};},
  });
  const pool={execute:async(sql:string)=>sql.startsWith('SELECT')?[rows]:[{}]};
  const input={companyId:'office',payload:{title:'Operational alert',body:'Fixture'}};
  const result=await module.exports.sendPushToCompanySupervisors(pool,input);
  assert.equal(result.attempted,1);assert.equal(result.delivered,1);assert.equal(sends[0].length,1);assert.equal(sends[0][0].to,rows[0].push_token);
  assert.equal(stored[0].registrations.length,1);assert.equal(stored[0].registrations[0].user_id,'51');
  offline=true;await assert.rejects(module.exports.sendPushToCompanySupervisors(pool,input),(error:Error)=>{assert.match(error.message,/verification is unavailable/);assert(!String(error).includes('private token'));return true;});assert.equal(sends.length,1);assert.equal(checks,2);
});
