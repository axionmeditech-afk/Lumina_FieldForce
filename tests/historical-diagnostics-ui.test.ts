import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import * as schema from '../lib/field-tracking/diagnostic-history';
import * as gaps from '../lib/field-tracking/gap-diagnostics';
import { diagnosticFixture } from './helpers/diagnostics-fixture';
import { nodes } from './helpers/screen-harness';

function harness() {
  const slots: any[] = []; let cursor=0, previous: any, cleanup: any, focused=true;
  const requests: { scope: any; current: ()=>boolean; resolve: (value: any)=>void; reject: (reason:any)=>void }[] = [];
  const probes: { resolve: (value:any)=>void; reject: (reason:any)=>void }[] = [];
  const auth = { user: { id: 'admin' } };
  const hooks = { createElement: (type: any, props: any, ...children: any[])=>({type,props:props||{},children}), Fragment:'Fragment',
    useState: (initial: any)=> { const i=cursor++; if(!(i in slots)) slots[i]=initial; return [slots[i],(value:any)=>{slots[i]=typeof value==='function'?value(slots[i]):value;}]; },
    useRef: (initial:any)=>{const i=cursor++;return slots[i]??={current:initial};},
    useCallback: (work: any,deps:any[])=>{const i=cursor++,before=slots[i];if(!before||deps.some((v,j)=>v!==before.deps[j])) slots[i]={work,deps}; return slots[i].work;},
  };
  const adapters:any = {react:hooks,'react-native':{StyleSheet:{create:(value:any)=>value,hairlineWidth:1},View:'View',Text:'Text',Pressable:'Pressable',ActivityIndicator:'Loading'},
    'expo-router':{useFocusEffect:(work:any)=>{if(previous!==work||!focused){cleanup?.();previous=work;cleanup=focused?work():undefined;}}},
    '@/contexts/AuthContext':{useAuth:()=>auth},'../api':{getDiagnosticHistoryPage:()=>{},getDiagnosticGapEvidence:()=>new Promise((resolve,reject)=>probes.push({resolve,reject}))},'../diagnostic-history':schema,'../gap-diagnostics':gaps,
    './diagnostic-loader':{loadDiagnosticHistory:(scope:any,_fetch:any,current:()=>boolean)=>new Promise((resolve,reject)=>requests.push({scope,current,resolve,reject}))},
  };
  const module={exports:{} as any};
  runInNewContext(transformSync(readFileSync('lib/field-tracking/admin/HistoricalDiagnostics.tsx','utf8')+'\nmodule.exports.StoredGapCheck=StoredGapCheck;',{loader:'tsx',format:'cjs',jsx:'transform'}).code,
    {module,exports:module.exports,Date,Promise,URLSearchParams,require:(name:string)=>adapters[name]});
  const props:any={employeeId:'51',companyId:'office',date:'2026-12-03',routeState:'partial or unverified',gaps:Array.from({length:20},(_,i)=>({sessionId:'session',from:'2026-12-03T05:00:00Z',to:'2026-12-03T05:30:00Z',minutes:30+i}))};
  return {requests,probes,props,auth,render:(name='HistoricalDiagnostics')=>{cursor=0;return module.exports[name]({...props,gap:props.gaps[0]});},blur:()=>{focused=false;cleanup?.();}};
}
const text=(tree:any):string=>typeof tree==='string'?tree:Array.isArray(tree)?tree.map(text).join(' '):tree?.children?text(tree.children):'';
const settle=()=>new Promise(resolve=>setImmediate(resolve));
test('historical UI fetches on opening, bounds gap rendering and does no periodic route requests',async()=>{
  const h=harness();let tree=h.render();assert.equal(h.requests.length,1);assert.ok(nodes(tree).some(n=>n.type==='Loading'));
  h.requests[0].resolve({samples:[diagnosticFixture()],available:true,complete:true,retentionDays:30});await settle();tree=h.render();
  assert.match(text(tree),/C: Saved route points/);assert.match(text(tree),/partial or unverified/);
  assert.equal((text(tree).match(/C: Saved/g)||[]).length,8);assert.equal(h.requests.length,1);
  nodes(tree).find(n=>n.type==='Pressable'&&text(n)==='Show more intervals').props.onPress();tree=h.render();
  assert.equal((text(tree).match(/C: Saved/g)||[]).length,16);assert.equal(h.requests.length,1);
  nodes(tree).find(n=>n.props.accessibilityLabel==='Refresh historical diagnostics').props.onPress();h.render();assert.equal(h.requests.length,2);
});
test('historical UI hides previous identity/day immediately and discards late responses after blur or scope change',async()=>{
  const h=harness();h.render();const old=h.requests[0];h.props.employeeId='52';h.render();assert.equal(old.current(),false);
  old.resolve({samples:[diagnosticFixture()],available:true,complete:true,retentionDays:30});await settle();
  assert.doesNotMatch(text(h.render()),/C: Saved/);
  h.requests[1].reject(Error('offline'));await settle();assert.match(text(h.render()),/could not be loaded/);
  h.auth.user.id='different-admin';assert.doesNotMatch(text(h.render()),/could not be loaded/);
  const latest=h.requests.at(-1)!;h.blur();assert.equal(latest.current(),false);latest.resolve({samples:[],available:true,complete:true,retentionDays:30});await settle();
  assert.doesNotMatch(text(h.render()),/All retained/);
});
test('stored point inspection is explicit, coalesces double taps and never converts server evidence into a claimed travelled path',async()=>{
  const h=harness();let tree=h.render('StoredGapCheck');assert.equal(h.probes.length,0);
  const press=nodes(tree).find(n=>n.type==='Pressable').props.onPress;press();press();assert.equal(h.probes.length,1);
  h.probes[0].resolve({inspectedPoints:5,usablePoints:3,complete:true,checkedAt:'2026-12-03T05:30:00Z'});await settle();
  tree=h.render('StoredGapCheck');assert.match(text(tree),/server now holds 3 usable/);assert.match(text(tree),/does not establish a continuous path/);
  nodes(tree).find(n=>n.type==='Pressable').props.onPress();h.blur();h.probes[1].resolve({inspectedPoints:5,usablePoints:5,complete:true,checkedAt:'2026-12-03T05:30:00Z'});await settle();
  assert.doesNotMatch(text(h.render('StoredGapCheck')),/holds 5/);
});
