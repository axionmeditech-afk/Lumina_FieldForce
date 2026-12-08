import assert from 'node:assert/strict';
import test from 'node:test';
import {once} from 'node:events';
import express from 'express';
import {registerAuthRoutes} from '../server/routes/auth.routes';

for (const endpoint of ['login', 'token']) {
  test(`${endpoint}: approval status uses storage, rejects wrong passwords, and survives stale cache`, async () => {
    let status = 'pending', offline = false, authenticated = 0;
    const app = express(); app.use(express.json());
    registerAuthRoutes(app, {
      requireAuth: (_q:any,_r:any,next:any)=>next(),
      requireRoles: ()=> (_q:any,_r:any,next:any)=>next(),
      initAuthUsersStore: async()=>{}, isMySqlStateEnabled:()=>true,
      checkAuthUserForSignup: async()=>null, normalizeEmail:(s:string)=>s.toLowerCase(),
      getLatestAccessRequestByEmail: ()=>{throw Error('must not read stale cache');},
      getLatestAccessRequestByEmailFromMySql: async()=>{
        if (offline) throw Object.assign(Error('private SQL must never escape'), {code:'ECONNRESET'});
        return {status,passwordHash:'test-password'};
      },
      matchesStoredPasswordHash:(hash:string,password:string)=>hash===password,
      authenticateCredentials:async()=>{authenticated++;return null;},
    });
    const server=app.listen(0,'127.0.0.1'); await once(server,'listening');
    const address=server.address(); assert(address&&typeof address!=='string');
    const request=(password='test-password')=>fetch(`http://127.0.0.1:${address.port}/api/auth/${endpoint}`, {
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({identifier:`pending-${endpoint}@example.test`,password}),
    });
    try {
      let response=await request(); assert.equal(response.status,403);
      assert.equal((await response.json()).code,'APPROVAL_PENDING'); assert.equal(authenticated,0);
      response=await request('wrong'); assert.equal(response.status,401);
      status='rejected'; response=await request(); assert.equal(response.status,403);
      assert.equal((await response.json()).code,'APPROVAL_REJECTED');
      status='approved'; response=await request(); assert.equal(response.status,401);
      assert.equal(authenticated,2); // approved status does not bypass actual credential authentication
      offline=true; response=await request(); assert.equal(response.status,503);
      assert.equal((await response.json()).code,'AUTH_UNAVAILABLE');
      offline=false; status='pending'; response=await request(); assert.equal(response.status,403);
      assert.equal((await response.json()).code,'APPROVAL_PENDING');
    } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  });
}
