import assert from 'node:assert/strict';
import test from 'node:test';
import {screenHarness} from './helpers/screen-harness';
const deferred=()=>{let resolve!:(value:any)=>void;return {promise:new Promise<any>(done=>{resolve=done;}),resolve:(value:any)=>resolve(value)};};
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
const visit={assignmentId:'visit-a',status:'pending',placeId:'place',placeName:'Fixture',latitude:23,longitude:72,scheduledDate:'2020-01-01',scheduledTime:'09:00',placeAddress:''};
const planned={source:'fixture',coordinates:[{latitude:23,longitude:72},{latitude:23.01,longitude:72.01}],maneuvers:[]};
function fixture(){
 let checkout:()=>void=()=>{},starts=0,writes=0,clears=0;const plan=deferred(),evidence=deferred(),complete=deferred();
 const api:any={getAttendanceStatus:async()=>({active:{id:'shift'}}),planFieldRoute:()=>plan.promise,
  getFieldVisitAssignments:async()=>[],getUsersRemote:async()=>[],startFieldVisitAssignment:async()=>{writes++;return {assignment:visit};},completeFieldVisitAssignment:()=>{writes++;return complete.promise;},
  location:{requestForegroundPermissionsAsync:async()=>({status:'granted'}),Accuracy:{High:4}},
  locationService:{getCurrentPositionWithTimeout:async()=>({coords:{latitude:23,longitude:72,heading:0,accuracy:5,speed:0}})},
  adapters:{'expo-speech':{stop:async()=>{},speak:async()=>{}},
    '@/contexts/VisitNavigationContext':{useVisitNavigation:()=>({session:null,setScreenExpanded:()=>{},start:async()=>{starts++;},clear:async()=>{clears++;},stop:()=>{}})},
    '@/lib/field-tracking/visit-navigation-lifecycle':{subscribeToVisitNavigationCheckout:(listener:any)=>{checkout=listener;return()=>{};}},
    '@/lib/field-tracking/visit-evidence':{captureFreshVisitEvidence:()=>evidence.promise},
  }};
 const h=screenHarness('app/(tabs)/field-visits.tsx','FieldVisitsScreen','  if (placePickerOpen && supervisor)',
  'startDirections,startVisit,completeVisit,openVisit,setSelectedVisit,selectedVisit,routing,visitActionBusy',api);
 h.auth.user={id:'employee',role:'employee'};h.render();h.effects();h.panel.setSelectedVisit(visit);h.render();
 return {h,plan,evidence,complete,checkout:()=>checkout(),counts:()=>({starts,writes,clears})};
}
test('checkout during route planning prevents delayed directions from starting',async()=>{
 const f=fixture();const work=f.h.panel.startDirections();await tick();f.checkout();f.plan.resolve(planned);await work;f.h.render();
 assert.equal(f.counts().starts,0);assert.equal(f.h.panel.routing,false);
});
test('visit GPS acquisition coalesces double taps and a workspace change prevents the old mutation',async()=>{
 const f=fixture();const work=f.h.panel.startVisit(visit);await f.h.panel.startVisit(visit);await tick();
 f.h.auth.company={id:'other'};f.h.render();f.evidence.resolve([]);await work;assert.equal(f.counts().writes,0);
});
test('late visit completion cannot clear a newly selected visit',async()=>{
 const f=fixture();f.evidence.resolve([]);const work=f.h.panel.completeVisit(visit);await tick();assert.equal(f.counts().writes,1);
 await f.h.panel.openVisit({...visit,assignmentId:'visit-b'});f.h.render();const clears=f.counts().clears;
 f.complete.resolve({ok:true,nextAssignment:null});await work;f.h.render();
 assert.equal(f.h.panel.selectedVisit.assignmentId,'visit-b');assert.equal(f.counts().clears,clears);
});
