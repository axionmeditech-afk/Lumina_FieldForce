import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

test('tracking host preference follows successful attendance reads and drops hosts removed from configuration', async () => {
  const env = { EXPO_PUBLIC_API_URL: 'https://first.example.test' };
  const calls: string[] = [];
  let failFirst = true;
  const module = { exports: {} as any };
  const code = readFileSync('lib/attendance-api.ts', 'utf8') + '\nmodule.exports.fixtureRead = () => fetchJson("/attendance/status");';
  runInNewContext(transformSync(code, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, process: { env }, __DEV__: false, URL, Headers, Error,
    require: (name: string) => name === 'expo-constants' ? { appOwnership: 'standalone' }
      : name === '@/lib/storage' ? { getSettings: async () => ({}), getApiToken: async () => 'fixture' }
        : name === '@/lib/global-loading' ? { beginGlobalLoading: () => () => {} } : {},
    fetch: async (url: string) => {
      calls.push(url); const status = failFirst && url.startsWith('https://first.example.test/') ? 503 : 200;
      return { status, ok: status === 200, headers: { get: () => 'application/json' }, text: async () => '{"active":null}' };
    },
  });
  const api = module.exports;
  const initial = Array.from(await api.getApiBaseUrlCandidates()) as string[];
  await api.fixtureRead();
  assert.equal(calls.length, 2);
  assert.equal((await api.getPreferredApiBaseUrlCandidates())[0], initial[1]);
  calls.length = 0; await api.fixtureRead(); assert.equal(calls.length, 1);
  assert.equal(calls[0], initial[1] + '/attendance/status');

  // A new module represents a fresh client; exercise removal using a configured
  // public host, rather than adding an internal setter for the preferred host.
  failFirst = false;
  const fresh = { exports: {} as any };
  runInNewContext(transformSync(code, { loader: 'ts', format: 'cjs' }).code, {
    module: fresh, exports: fresh.exports, process: { env }, __DEV__: false, URL, Headers, Error,
    require: (name: string) => name === 'expo-constants' ? { appOwnership: 'standalone' }
      : name === '@/lib/storage' ? { getSettings: async () => ({}), getApiToken: async () => 'fixture' }
        : name === '@/lib/global-loading' ? { beginGlobalLoading: () => () => {} } : {},
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{"active":null}' }),
  });
  await fresh.exports.fixtureRead();
  assert.equal((await fresh.exports.getPreferredApiBaseUrlCandidates())[0], initial[0]);
  env.EXPO_PUBLIC_API_URL = 'https://replacement.example.test';
  const changed = Array.from(await fresh.exports.getPreferredApiBaseUrlCandidates());
  assert.equal(changed[0], 'https://replacement.example.test/api');
  assert(!changed.includes(initial[0]));
});


test('auth service errors stay concise and a token mutation is not replayed across API bases',async()=>{
 const module={exports:{} as any};let calls=0;
 const code=readFileSync('lib/attendance-api.ts','utf8')+'\nmodule.exports.fixtureToken=()=>fetchJson("/auth/token",{method:"POST"});';
 runInNewContext(transformSync(code,{loader:'ts',format:'cjs'}).code,{
  module,exports:module.exports,process:{env:{EXPO_PUBLIC_API_URL:'https://first.example.test'}},__DEV__:false,URL,Headers,Error,
  require:(name:string)=>name==='expo-constants'?{appOwnership:'standalone'}:name==='@/lib/storage'?{getSettings:async()=>({}),getApiToken:async()=>null}:name==='@/lib/global-loading'?{beginGlobalLoading:()=>()=>{}}:{},
  fetch:async()=>{calls++;return {status:503,ok:false,headers:{get:()=> 'application/json'},text:async()=>JSON.stringify({code:'AUTH_MAINTENANCE',message:'Scheduled maintenance. Try again shortly.'})};},
 });
 await assert.rejects(module.exports.fixtureToken(),(error:any)=>error.message==='Scheduled maintenance. Try again shortly.'&&error.status===503&&error.code==='AUTH_MAINTENANCE');assert.equal(calls,1);
});
