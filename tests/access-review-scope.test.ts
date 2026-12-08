import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import {once} from 'node:events';
import {canReviewAccessRequest,type AccessReviewScope} from '../server/services/access-review-scope';
import {registerAuthRoutes} from '../server/routes/auth.routes';
const scope:AccessReviewScope={role:'manager',companyIds:['own'],companies:[{id:'own',name:'Own Office'},{id:'foreign',name:'Foreign Office'}]};
test('review scope rejects foreign, unassigned, removed, mixed and ambiguous workspaces',()=>{
  assert(canReviewAccessRequest(scope,{status:'pending',requestedCompanyName:' own office '}));
  assert(canReviewAccessRequest(scope,{status:'approved',assignedCompanyIds:['own']}));
  for(const request of [{status:'pending',requestedCompanyName:'Foreign Office'},{status:'pending'},
    {status:'approved',requestedCompanyName:'Own Office',assignedCompanyIds:[]},{assignedCompanyIds:['own','foreign']},{assignedCompanyIds:['removed']}])assert.equal(canReviewAccessRequest(scope,request),false);
  assert.equal(canReviewAccessRequest({...scope,companies:[...scope.companies,{id:'duplicate',name:'Own Office'}]},{status:'pending',requestedCompanyName:'Own Office'}),false);
  assert(canReviewAccessRequest({...scope,role:'admin'},{status:'pending'}));
});
test('access-request HTTP never exposes stale unscoped cache after a database failure',async()=>{
  const app=express();let offline=true,seen='';
  registerAuthRoutes(app,{requireAuth:(req:any,_res:any,next:any)=>{req.auth={sub:'old-manager',role:'manager'};next();},
    requireRoles:()=> (_req:any,_res:any,next:any)=>next(),firstString:(v:any)=>String(v||''),parseRequestStatus:(v:string)=>v||null,isMySqlStateEnabled:()=>true,
    getVerifiedRequestUser:()=>({id:'51'}),accessRequestsById:new Map([['secret',{id:'secret',requestedAt:'2026-01-01'}]]),toPublicAccessRequest:(r:any)=>({id:r.id}),
    authRegistration:{list:async(actor:string)=>{seen=actor;if(offline)throw Error('DB private detail');return [{id:'own'}];}},
  });
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert(address&&typeof address!=='string');
  try {
    const url=`http://127.0.0.1:${address.port}/api/admin/access-requests?status=pending`;
    const failed=await fetch(url);assert.equal(failed.status,503);assert(!(await failed.text()).includes('secret'));
    offline=false;const ok=await fetch(url);assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store');assert.deepEqual(await ok.json(),[{id:'own'}]);assert.equal(seen,'51');
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
