import assert from 'node:assert/strict';
import test from 'node:test';
import {createAuthRegistration} from '../server/services/auth-registration';

function fixture(saved:string|null) {
  let stored=saved,writes=0;
  const companies=[{id:'first',name:'First Office'},{id:'second',name:'Second Office'}];
  const conn:any={beginTransaction:async()=>{},commit:async()=>{},rollback:async()=>{},release:()=>{},
    query:async(sql:string,params:any[]=[])=>{
      if(sql.includes('GET_LOCK'))return [[{acquired:1}]];
      if(sql.includes('RELEASE_LOCK'))return [[{released:1}]];
      if(sql.startsWith('SELECT rowid FROM nmy5_user'))return [[]];
      if(sql.startsWith('SELECT rowid,email,login,datec'))return [[{rowid:51,email:'owner@test',datec:new Date('2026-01-01'),statut:1}]];
      if(sql.startsWith('SELECT company_ids_json'))return [stored===null?[]:[{company_ids_json:stored}]];
      if(sql.startsWith('SELECT id,name FROM lff_companies'))return [companies.filter(row=>sql.includes('WHERE id IN')?params.includes(row.id):row.name.toLowerCase()===params[0])];
      if(sql.includes('FROM lff_geofences'))return [[]];
      throw Error('Unhandled fixture query: '+sql);
    },execute:async(sql:string,params:any[])=>{
      if(sql.startsWith('INSERT INTO lff_user_workspace_access')){writes++;stored=params[1];}
      return [{affectedRows:1}];
    },
  };
  const pool:any={execute:async()=>[{}],getConnection:async()=>conn};
  const flow=createAuthRegistration({pool:async()=>pool,prepare:async()=>{},upsert:async(record:any)=>{record.user.id='51';},
    writeRequest:async()=>{},readRequest:async()=>null,buildUser:()=>({}),grant:async()=>{},authorize:async()=>{}});
  const record={user:{id:'old-app',email:'owner@test',role:'admin',companyIds:[] as string[],companyId:''},passwordHash:'scrypt$v=1$'+'a'.repeat(22)+'$'+'a'.repeat(86)};
  return {record,create:()=>flow.create(record,'First Office',{kind:'admin',actorId:'1',systemAdministrator:false}),get stored(){return stored;},get writes(){return writes;}};
}
test('provisioning preserves recovered multi-workspace decisions and their priority',async()=>{
  const f=fixture('["second","first"]');await f.create();assert.equal(f.stored,'["second","first"]');assert.equal(f.writes,0);
  assert.deepEqual(f.record.user.companyIds,['second','first']);assert.equal(f.record.user.companyId,'second');
});
test('explicit saved empty access cannot be repopulated by the registration company name',async()=>{
  const f=fixture('[]');await f.create();assert.equal(f.stored,'[]');assert.equal(f.writes,0);assert.deepEqual(f.record.user.companyIds,[]);
});
test('provisioning retains missing-workspace evidence but does not present removed workspaces as active access',async()=>{
  const f=fixture('["removed","second"]');await f.create();assert.equal(f.stored,'["removed","second"]');assert.equal(f.writes,0);
  assert.deepEqual(f.record.user.companyIds,['second']);assert.equal(f.record.user.companyId,'second');
});
test('new access initializes from a real workspace, while corrupt recovered access fails closed',async()=>{
  const fresh=fixture(null);await fresh.create();assert.equal(fresh.stored,'["first"]');assert.equal(fresh.writes,1);
  for(const raw of ['{}','[1]','[" "]','invalid']) {
    const broken=fixture(raw);await assert.rejects(broken.create());assert.equal(broken.stored,raw);assert.equal(broken.writes,0);
  }
});
