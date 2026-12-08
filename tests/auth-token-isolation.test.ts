import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {transformSync} from 'esbuild';
function fixture(){
 const source=ts.createSourceFile('storage.ts',readFileSync('lib/storage.ts','utf8'),ts.ScriptTarget.Latest,true);
 const names=['getApiToken','setApiToken','setPendingApiToken','syncBackendAuthenticatedUser'];
 const body=names.map(name=>{const declaration=source.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text===name);assert(declaration,name);return declaration.getText(source);}).join('\n');
 let user:any={id:'A',companyId:'office'},store:Record<string,string>={A:'token-A',B:'token-B',__global__:'token-B'},beforePublish:(()=>void)|null=null;
 const module={exports:{} as any};
 const globals:any={module,exports:module.exports,Error,Promise,Date,Object,GLOBAL_API_TOKEN_KEY:'__global__',KEYS:{USER:'user'},
  getCurrentUser:async()=>user,readApiTokenStore:async()=>({...store}),writeApiTokenStore:async(value:any)=>{store={...value};},
  resetRemoteStateRuntimeCaches:()=>{},flushPendingRemoteStateWrites:async()=>{},seedDataIfNeeded:async()=>{},normalizeUserProfile:(value:any)=>value,
  getCompanyProfiles:async()=>[{id:'office',name:'Office',primaryBranch:'Branch'}],normalizeCompanyIds:(_ids:any,id:string)=>[id],
  upsertEmployeeForCompany:async()=>{beforePublish?.();},setItem:async(key:string,value:any)=>{assert.equal(key,'user');user=value;},
 };
 runInNewContext(transformSync(body,{loader:'ts',format:'cjs'}).code,globals);
 return {api:module.exports,store:()=>store,user:()=>user,setUser:(value:any)=>{user=value;},setStore:(value:any)=>{store=value;},beforePublish:(work:any)=>{beforePublish=work;}};
}
test('selected accounts never borrow another account/global token; signed-out bootstrap does not select an arbitrary saved account',async()=>{
 const f=fixture();assert.equal(await f.api.getApiToken(),'token-A');
 f.setStore({B:'token-B',__global__:'token-B'});assert.equal(await f.api.getApiToken(),null);
 f.setUser(null);assert.equal(await f.api.getApiToken(),'token-B');
 f.setStore({B:'token-B'});assert.equal(await f.api.getApiToken(),null);
});
test('new login verifies its own pending token before binding; it preserves the previous account token',async()=>{
 const f=fixture();await f.api.setPendingApiToken('new-C');assert.equal(await f.api.getApiToken(),'token-A');
 await f.api.syncBackendAuthenticatedUser({id:'C',companyId:'office'},'new-C');
 assert.equal(f.user().id,'C');assert.equal(await f.api.getApiToken(),'new-C');assert.equal(f.store().A,'token-A');
 const fresh=fixture();fresh.setUser(null);fresh.setStore({});await fresh.api.setPendingApiToken('fresh');
 await fresh.api.syncBackendAuthenticatedUser({id:'new-user',companyId:'office'},'fresh');assert.equal(await fresh.api.getApiToken(),'fresh');
});
test('superseded login proof and stale token invalidation cannot replace or clear a newer login',async()=>{
 const f=fixture();await f.api.setPendingApiToken('attempt-C');f.beforePublish(()=>f.setStore({...f.store(),__global__:'attempt-D'}));
 await assert.rejects(f.api.syncBackendAuthenticatedUser({id:'C',companyId:'office'},'attempt-C'),/Sign-in changed/);assert.equal(f.user().id,'A');
 f.setStore({A:'new-A',B:'token-B',__global__:'new-A'});await f.api.setApiToken(null,'old-A');assert.equal(f.store().A,'new-A');
 await f.api.setApiToken(null,'new-A');assert.equal(await f.api.getApiToken(),null);assert.equal(f.store().__global__,undefined);assert.equal(f.store().B,'token-B');
 const switched=fixture();switched.beforePublish(()=>switched.setUser({id:'B',companyId:'office'}));
 await assert.rejects(switched.api.syncBackendAuthenticatedUser({id:'A',companyId:'office'},'token-A'),/Sign-in changed/);
 assert.equal(switched.user().id,'B');
});
