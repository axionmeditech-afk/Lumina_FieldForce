import assert from 'node:assert/strict';
import test from 'node:test';
import {screenHarness} from './helpers/screen-harness';
const deferred=()=>{let resolve!:(value?:any)=>void;const promise=new Promise<any>(done=>{resolve=done;});return {promise,resolve};};
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
const route={coordinates:[{latitude:23,longitude:72},{latitude:23.001,longitude:72.001}],maneuvers:[],distanceMetres:100,durationSeconds:60,source:'fixture'};
const candidate=(id='visit')=>({visit:{assignmentId:id,placeName:id,latitude:23,longitude:72,status:'pending'},route,position:null,heading:null,speed:null,accuracy:null,attendanceId:'shift'});
function harness(){
 const data=new Map<string,string>(),watchers:{callback:any,removed:number}[]=[],notices:string[]=[];
 let checkout:()=>any=()=>{},watchGate:Promise<any>|null=null,status=async()=>({active:{id:'shift'}}),permissionGate:Promise<any>|null=null;
 const arrival=deferred();let canArrive=false;
 const api:any={memoized:true,getAttendanceStatus:()=>status(),getFieldVisitAssignments:async()=>[],confirmFieldVisitArrival:()=>arrival.promise,
   location:{getForegroundPermissionsAsync:()=>permissionGate||Promise.resolve({status:'granted'}),Accuracy:{High:4},
     watchPositionAsync:async(_options:any,callback:any)=>{const item={callback,removed:0};watchers.push(item);if(watchGate)await watchGate;return {remove:()=>{item.removed++;}};}},
   adapters:{'@react-native-async-storage/async-storage':{getItem:async(key:string)=>data.get(key)||null,setItem:async(key:string,value:string)=>{data.set(key,value);},removeItem:async(key:string)=>{data.delete(key);}},
    'expo-speech':{stop:async()=>{},speak:async()=>{}},
    '@/lib/field-tracking/visit-navigation-lifecycle':{subscribeToVisitNavigationCheckout:(listener:any)=>{checkout=listener;return()=>{checkout=()=>{};};}},
    '@/lib/field-tracking/visit-evidence':{isEvidenceInsideVisitGeofence:()=>canArrive,toVisitLocationEvidence:()=>null},
    '@/lib/employee-notifications':{notifyVisitNavigationStarted:async(id:string)=>{notices.push('start:'+id);},notifyVisitArrived:async(id:string)=>{notices.push('arrive:'+id);},notifyRouteUpdated:async()=>{}},
   }};
 const h=screenHarness('contexts/VisitNavigationContext.tsx','VisitNavigationSessionProvider','  const value = useMemo<NavigationContextValue','start,clear,stop,setPreview,session,busy',api);
 h.props.userId='employee';h.render();h.effects();
 return {h,data,watchers,notices,arrival,checkout:()=>checkout(),watchGate:(gate:Promise<any>|null)=>{watchGate=gate;},permissionGate:(gate:Promise<any>)=>{permissionGate=gate;},status:(work:any)=>{status=work;},arrive:()=>{canArrive=true;},key:'@lumina_visit_navigation:v1:employee'};
}

test('checkout during watcher startup removes the late subscription and cannot resurrect navigation',async()=>{
 const f=harness();await tick();const gate=deferred();f.watchGate(gate.promise);
 const starting=f.h.panel.start(candidate());await tick();assert.equal(f.watchers.length,1);
 await f.checkout();gate.resolve();await assert.rejects(starting,/Directions changed/);f.h.render();
 assert.equal(f.h.panel.session,null);assert.equal(f.h.panel.busy,false);assert.equal(f.watchers[0].removed,1);assert.deepEqual(f.notices,[]);
});
test('one successful start owns one watcher; stale callback cannot move a replacement visit',async()=>{
 const f=harness();await tick();await f.h.panel.start(candidate());f.h.render();f.h.effects();await tick();
 assert.equal(f.watchers.length,1,'active-state effect must not start a second watch');
 await f.h.panel.start(candidate('second'));f.h.render();
 f.watchers[0].callback({coords:{latitude:88,longitude:99},timestamp:Date.now()});f.h.render();
 assert.equal(f.h.panel.session.visit.assignmentId,'second');assert.equal(f.h.panel.session.position,null);assert.equal(f.watchers[0].removed,1);
});
test('unmount while permission is pending cannot create a native watcher',async()=>{
 const f=harness();await tick();const gate=deferred();f.permissionGate(gate.promise);
 const starting=f.h.panel.start(candidate());await tick();f.h.dispose();gate.resolve({status:'granted'});
 await assert.rejects(starting,/Directions changed/);assert.equal(f.watchers.length,0);
});
test('late arrival acknowledgement cannot stop or announce arrival for a replacement navigator',async()=>{
 const f=harness();await tick();const first={...candidate(),position:{latitude:23,longitude:72}};
 await f.h.panel.start(first);f.arrive();f.h.render();f.h.effects();await tick();
 await f.h.panel.start(candidate('second'));f.h.render();
 f.arrival.resolve({assignment:{...first.visit,status:'pending'}});await tick();f.h.render();
 assert.equal(f.h.panel.session.visit.assignmentId,'second');assert.equal(f.h.panel.session.status,'active');
 assert.equal(f.watchers[1].removed,0);assert(!f.notices.some(item=>item.startsWith('arrive:')));
});
test('saved navigation from a different attendance never resumes after hydration',async()=>{
 const f=harness();f.data.set(f.key,JSON.stringify({...candidate(),attendanceId:'old-shift',status:'active'}));await tick();f.h.render();f.h.effects();await tick();
 assert.equal(f.h.panel.session,null);assert.equal(f.watchers.length,0);assert.equal(f.data.has(f.key),false);
});
