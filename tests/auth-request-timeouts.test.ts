import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {transformSync} from 'esbuild';
import ts from 'typescript';
function runtime(names:string[],globals:any={}){
 const source=ts.createSourceFile('api.ts',readFileSync('lib/attendance-api.ts','utf8'),ts.ScriptTarget.Latest,true);
 const code=names.map(name=>{const n=source.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text===name);assert(n,name);return n.getText(source);}).join('\n');
 const module={exports:{} as any};runInNewContext(transformSync(code+'\nmodule.exports={'+names.join(',')+'};',{loader:'ts',format:'cjs'}).code,{module,exports:module.exports,AbortController,Error,Promise,setTimeout,clearTimeout,...globals});return module.exports;
}
test('interactive login/signup allow Render startup and do not swallow requested transport errors',async()=>{
 const calls:any[]=[];let fail=false;
 const api=runtime(['issueApiToken','getAuthenticatedApiUser','submitAccessRequestToBackend'],{getOrCreateDeviceId:async()=>'device',setPendingApiToken:async()=>{},isDeviceSessionLockedMessage:()=>false,fetchJsonWithTimeout:async(path:string,_init:any,ms:number)=>{calls.push({path,ms});if(fail)throw Error('Server unavailable');return {token:'token',user:{id:'1'},ok:true};}});
 await api.issueApiToken('User','secret');await api.getAuthenticatedApiUser();await api.submitAccessRequestToBackend({});
 assert.deepEqual(calls.map(c=>c.ms),[90000,30000,90000]);fail=true;
 await assert.rejects(api.issueApiToken('User','secret',{throwOnError:true}),/Server unavailable/);
 assert.equal(await api.issueApiToken('User','secret'),null);
});
test('request deadline keeps one request active, aborts on expiry and clears timer',async()=>{
 let callback!:()=>void,ms=0,signal:AbortSignal|undefined,requests=0,cleared=0;
 const api=runtime(['fetchJsonWithTimeout'],{setTimeout:(cb:()=>void,delay:number)=>{callback=cb;ms=delay;return 1;},clearTimeout:()=>{cleared++;},fetchJson:(_p:string,init:any)=>{requests++;signal=init.signal;return new Promise(()=>{});}});
 const pending=assert.rejects(api.fetchJsonWithTimeout('/auth/token',{},90000),/90 seconds/);
 assert.equal(ms,90000);assert.equal(signal?.aborted,false);assert.equal(requests,1);callback();await pending;assert.equal(signal?.aborted,true);assert.equal(cleared,1);
});
test('login makes one token request and surfaces an outage without retrying different identities',async()=>{
 const source=ts.createSourceFile('context.tsx',readFileSync('contexts/AuthContext.tsx','utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 let login:ts.VariableDeclaration|undefined;function visit(n:ts.Node){if(ts.isVariableDeclaration(n)&&n.name.getText(source)==='login')login=n;ts.forEachChild(n,visit);}visit(source);assert(login?.initializer);
 let calls=0;const module={exports:{} as any};runInNewContext(transformSync('module.exports='+login.initializer.getText(source),{loader:'tsx',format:'cjs'}).code,{module,exports:module.exports,isStandaloneRuntime:false,backendAuthRequired:true,isDeviceSessionLockedError:()=>false,Error,Promise,setTimeout,issueApiToken:async(_id:string,_pw:string,options:any)=>{calls++;assert.equal(options.timeoutMs,90000);assert.equal(options.throwOnError,true);throw Error('Server unavailable');}});
 const result=await module.exports('User','secret');assert.equal(result.ok,false);assert.equal(result.message,'Server unavailable');assert.equal(calls,1);
});
