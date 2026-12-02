import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { createRequire } from 'node:module';

const requireModule = createRequire(import.meta.url);
/** Runs real screen callbacks/JSX with deterministic hooks; no native runtime or requests. */
export function screenHarness(file:string, component:string, marker:string, expose:string, api:Record<string,any> = {}) {
  const slots:any[]=[],pending:(()=>void)[]=[],layout:(()=>void)[]=[]; let cursor=0,focused=true;
  const auth:any={ user:{ id:'1',role:'admin',email:'admin@example.test' },company:{ id:'office' },refreshSession:async()=>{} };
  const hooks:any={
    createElement:(type:any,props:any,...children:any[])=>({ type,props:props || {},children }),Fragment:'Fragment',
    useState:(initial:any)=>{ const index=cursor++; if(!(index in slots)) slots[index]=typeof initial==='function' ? initial() : initial;
      return [slots[index],(value:any)=>{ slots[index]=typeof value==='function' ? value(slots[index]) : value; }]; },
    useRef:(initial:any)=>{ const index=cursor++; return slots[index] ??= {current:initial}; },
    useMemo:(work:any)=>work(),useCallback:(work:any)=>work,
    useLayoutEffect:(work:any,deps:any[])=>{ const index=cursor++,before=slots[index];
      if(!before || !deps || deps.some((value,i)=>value!==before.deps[i])) { slots[index]={deps,cleanup:before?.cleanup}; layout.push(()=>{ slots[index].cleanup?.(); slots[index].cleanup=work(); }); } },
    useEffect:(work:any,deps:any[])=>{ const index=cursor++,before=slots[index];
      if(!before || !deps || deps.some((value,i)=>value!==before.deps[i])) { slots[index]={deps,cleanup:before?.cleanup}; pending.push(()=>{ slots[index].cleanup?.(); slots[index].cleanup=work(); }); } },
  };
  const source=readFileSync(file,'utf8').replace(/\r\n/g,'\n'); assert(source.includes(marker),file);
  const instrumented=source.replace(marker,`globalThis.panel={${expose}};\n${marker}`);
  const timers=new Set<()=>void>();
  const listeners=new Set<(state:string)=>void>(),intervals=new Set<()=>void>();
  const appState={currentState:'active',addEventListener:(_event:string,work:(state:string)=>void)=>{listeners.add(work);return {remove:()=>listeners.delete(work)};}};
  const visitNavigation={session:null,setScreenExpanded:()=>{}};
  const adapters:Record<string,any>={ react:hooks,'react-native':new Proxy({StyleSheet:{create:(value:any)=>value},Alert:{alert:api.alert || (()=>{})},AppState:appState},{get:(target:any,key:string)=>target[key] || key}),
    '@expo/vector-icons/Ionicons':'Icon','@/contexts/AuthContext':{useAuth:()=>auth},'@/contexts/ThemeContext':{useAppTheme:()=>({colors:{}})},
    '@/lib/attendance-api':api,'./AccountRecoveryPanel':{AccountRecoveryPanel:'RecoveryPanel'},
    'expo-crypto':{randomUUID:requireModule('node:crypto').randomUUID},'expo-location':api.location || {},'expo-speech':{},'expo-router':{useIsFocused:()=>focused,useNavigation:()=>({}),router:{}},
    'react-native-safe-area-context':{SafeAreaView:'SafeAreaView'},
    '@/contexts/VisitNavigationContext':{useVisitNavigation:()=>visitNavigation},
    '@/lib/field-tracking/api':api,'@/lib/field-tracking/components/RouteMap':{RouteMap:'RouteMap'},
    '@/lib/location-service':api.locationService || {},'@/lib/field-tracking/visit-evidence':{},
    '@/lib/field-tracking/visit-navigation-lifecycle':{subscribeToVisitNavigationCheckout:()=>()=>{}},
  };
  const module={exports:{} as any};
  const props:Record<string,any>={};
  const context:any={module,exports:module.exports,console,Date,Promise,Error,JSON,queueMicrotask,
    setTimeout:(work:()=>void)=>{timers.add(work); return work;},clearTimeout:(work:()=>void)=>timers.delete(work),
    setInterval:(work:()=>void)=>{intervals.add(work);return work;},clearInterval:(work:()=>void)=>intervals.delete(work),
    require:(name:string)=>name in adapters ? adapters[name] : name.startsWith('@/lib/') ? requireModule('../../lib/'+name.slice(6)) : requireModule(name),
  };
  runInNewContext(transformSync(instrumented,{loader:'tsx',format:'cjs',jsx:'transform'}).code,context);
  return {auth,props,render:()=>{cursor=0; const tree=module.exports[component](props);while(layout.length)layout.shift()!();return tree;},get panel(){return context.panel;},
    focus:(value:boolean)=>{focused=value;},background:(value:string)=>{appState.currentState=value;for(const work of listeners)work(value);},intervals,
    effects:()=>{while(pending.length)pending.shift()!();},dispose:()=>{for(const slot of slots)slot?.cleanup?.();},
    timers:async()=>{for(const work of [...timers]){timers.delete(work);await work();}},
  };
}
export function nodes(tree:any):any[] {
  if(!tree || typeof tree!=='object')return [];
  if(Array.isArray(tree))return tree.flatMap(nodes);
  return [tree,...nodes(tree.children)];
}
