import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import {once} from 'node:events';
import {registerCredentialRolloutGuard} from '../server/services/credential-rollout';

test('pending production cutover listens and retains existing-session routes while guarding credential writes',async()=>{
 const app=express();const env:Partial<NodeJS.ProcessEnv>={RENDER:'true'};
 registerCredentialRolloutGuard(app,env);
 let writes=0;app.use((_req,res)=>{writes++;res.json({ok:true});});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 const addr=server.address();assert(addr&&typeof addr!=='string');const base=`http://127.0.0.1:${addr.port}`;
 try{
  const blocked=['/api/auth/login','/api/auth/token','/api/auth/access-request','/api/admin/access-requests/123/review','/api/admin/create-admin','/api/users/123/credentials','/API/AUTH/LOGIN/'];
  for(const path of blocked){const response=await fetch(base+path,{method:'POST'});assert.equal(response.status,503);assert.equal(response.headers.get('retry-after'),'60');assert.equal((await response.json() as any).code,'CREDENTIAL_CUTOVER_PENDING');}
  assert.equal(writes,0);
  for(const [path,method] of [['/','GET'],['/api/auth/me','GET'],['/api/auth/logout','POST'],['/api/field-tracking/points','POST'],['/api/attendance','POST'],['/api/users/123/credentials','GET'],['/api/auth/login','OPTIONS']]){
    assert.equal((await fetch(base+path,{method})).status,200);
  }
  env.LFF_CREDENTIAL_CUTOVER='account-owned-v1';
  for(const path of blocked)assert.equal((await fetch(base+path,{method:'POST'})).status,200);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
