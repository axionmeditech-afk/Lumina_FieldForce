import assert from 'node:assert/strict';
import test from 'node:test';
import { captureEvidenceHealth } from '../lib/field-tracking/tracking/capture-health';
import { readCaptureDiagnostics, recordCaptureDiagnostic, type CaptureDiagnostics } from '../lib/field-tracking/tracking/capture-diagnostics';
import { screenHarness, nodes } from './helpers/screen-harness';
import { recordUploadDiagnostic } from '../lib/field-tracking/tracking/upload-diagnostics';

const now=Date.now(), iso=(age:number)=>new Date(now-age).toISOString();
const diagnostics=(callbackAge:number,fixAge:number):CaptureDiagnostics=>({...readCaptureDiagnostics(null,'session'),lastCallbackAt:iso(callbackAge),lastAcceptedAt:iso(fixAge)});

test('capture health separates absent callbacks, rejected/poor fixes and recent usable stationary evidence',()=>{
  assert.equal(captureEvidenceHealth(null,now,300000).kind,'waiting');
  assert.equal(captureEvidenceHealth(diagnostics(600000,600000),now,300000).kind,'callback_gap');
  assert.equal(captureEvidenceHealth(diagnostics(1000,600000),now,300000).kind,'fix_gap');
  assert.equal(captureEvidenceHealth(diagnostics(1000,120000),now,300000).healthy,true);
  assert.equal(captureEvidenceHealth(diagnostics(-600000,0),now,300000).healthy,false);
});

test('storage failure stays actionable through coalesced callbacks until a durable write succeeds',()=>{
  let value = diagnostics(1000,1000);
  const event = { source: 'background' as const, callbackAt: now, fixAt: now, accuracy: 8, rejectionReason: null };
  value = recordCaptureDiagnostic(value, { ...event, outcome: 'storage_failed' });
  assert.equal(captureEvidenceHealth(value, now, 300000).kind, 'storage_error');
  value = recordCaptureDiagnostic(value, { ...event, outcome: 'coalesced', rejectionReason: 'stationary_noise' });
  assert.equal(captureEvidenceHealth(value, now, 300000).kind, 'storage_error');
  value = recordCaptureDiagnostic(value, { ...event, outcome: 'stored' });
  assert.equal(captureEvidenceHealth(value, now, 300000).healthy, true);
  assert.equal(value.storageFailures, 1, 'retain past failure count after recovery');
});

test('employee health offers recovery for a queue failure even with recent good GPS',async()=>{
  const {h,setDiagnostics}=harness();
  setDiagnostics(recordCaptureDiagnostic(diagnostics(1000,1000), { source:'background',callbackAt:now,fixAt:now,accuracy:8,rejectionReason:null,outcome:'storage_failed' }));
  h.render();await h.panel.refresh();const tree=h.render();
  assert.equal(h.panel.trackingHealthy,false);assert.match(h.panel.title,/saved/);
  assert.match(h.panel.detail,/storage/);
  assert.ok(nodes(tree).some(n=>n.props.accessibilityLabel==='Open attendance to review tracking'));
});

function harness(options: { expoGo?: boolean; backgroundCapable?: boolean; active?: boolean; focused?: boolean } = {}){
  let diag=diagnostics(600000,600000),reads=0,nativeTask=true,lookupFailure=false;
  let readWork=async()=>{};
  const state=new Map<string,string>();const opened:string[]=[];
  let sessionId='session', historyPending=false;
  let pending=0,oldestPendingAt:string|null=null;
  let archiveReads=0,archiveWork=async()=>null as any;
  const db = {getActiveSession:async()=>options.active===false?null:{id:sessionId},getLastPoint:async(_id:string)=>null as any,
    getState:async(key:string)=>key==='capture_diagnostics'?JSON.stringify(diag):state.get(key)||null,
    getLatestCaptureArchive:async(owner:string)=>{assert.equal(owner,h.auth.user.id);archiveReads++;return archiveWork();}};
  const h=screenHarness('components/TrackingHealthSetup.tsx','TrackingHealthSetup','  const openBatterySettings','refresh, snapshot, title, detail, trackingHealthy',{
    memoized:true,
    native:{Platform:{OS:'android',constants:{Manufacturer:'Fixture'}}},
    location:{hasStartedLocationUpdatesAsync:async()=>{if(lookupFailure)throw Error('native query unavailable');return nativeTask;}},
    adapters:{
      '@/lib/field-tracking/config':{fieldTrackingConfig:{locationTaskName:'fixture',trackingGapCriticalMs:300000,isExpoGo:Boolean(options.expoGo)}},
      '@/lib/field-tracking/tracking/tracker':{readFieldPermissions:async()=>({precisePermission:true,backgroundPermission:true,locationServicesEnabled:true,backgroundCapable:options.backgroundCapable ?? true})},
      '@/lib/field-tracking/tracking/owned-health':{readOwnedTrackingHealth:async()=>{reads++;await readWork();return {session:options.active===false?null:{id:sessionId},pending,oldestPendingAt,historyPending};}},
      '@/lib/field-tracking/tracking/database':db,
      'expo-router':{useIsFocused:()=>options.focused!==false,router:{push:(route:string)=>opened.push(route)}},
    },
  });
  h.auth.user.role='employee';
  return {h,opened,db,state,archiveReads:()=>archiveReads,setArchiveWork:(work:()=>Promise<any>)=>{archiveWork=work;},setPending:(count:number,oldest:string|null)=>{pending=count;oldestPendingAt=oldest;},setSession:(value:string)=>{sessionId=value;},setHistoryPending:(value:boolean)=>{historyPending=value;},reads:()=>reads,setReadWork:(work:()=>Promise<void>)=>{readWork=work;},setLookupFailure:(value:boolean)=>{lookupFailure=value;},setNativeTask:(value:boolean)=>{nativeTask=value;},setDiagnostics:(value:typeof diag)=>{diag=value;}};
}

const settle=()=>new Promise<void>(resolve=>setImmediate(resolve));
function openDiagnostics(h:ReturnType<typeof harness>['h']){
  const control=nodes(h.render()).find(n=>n.props.accessibilityRole==='button'&&n.props.accessibilityState?.expanded===false)!;
  control.props.onPress();h.render();h.effects();return h.render();
}
test('previous shift summary is on demand, owner-scoped, explicit about limits, and retryable',async()=>{
  const {h,setArchiveWork,archiveReads}=harness();
  h.render();h.effects();await h.panel.refresh();h.render();assert.equal(archiveReads(),0);
  let tree=openDiagnostics(h);assert.equal(archiveReads(),0);
  const read=()=>nodes(tree).find(n=>n.props.accessibilityLabel==='Read previous shift summary')!.props.onPress();
  setArchiveWork(async()=>{throw Error('private sqlite failure');});read();await settle();tree=h.render();
  assert.match(JSON.stringify(tree),/Saved summary could not be read/);assert.doesNotMatch(JSON.stringify(tree),/private sqlite/);
  setArchiveWork(async()=>({sessionId:'previous',recordedAt:iso(3600000),capture:{...diagnostics(3600000,3600000),deliveryCount:4,stored:3,storageFailures:1}}));
  read();await settle();tree=h.render();
  assert.match(JSON.stringify(tree),/Previous shift · saved/);assert.match(JSON.stringify(tree),/do not establish a gap cause or confirm upload/);
  assert.match(JSON.stringify(tree),/Upload history not recorded/);
  assert.equal(archiveReads(),2);h.dispose();
});

test('late saved summary cannot leak across account change or reopen and empty state is honest',async()=>{
  const {h,setArchiveWork}=harness();h.render();h.effects();let tree=openDiagnostics(h);
  let resolve!:(value:any)=>void;setArchiveWork(()=>new Promise(done=>{resolve=done;}));
  nodes(tree).find(n=>n.props.accessibilityLabel==='Read previous shift summary')!.props.onPress();
  h.auth.user={id:'second',role:'employee'};h.render();h.effects();
  resolve({sessionId:'private-old-session',recordedAt:iso(1000),capture:diagnostics(1000,1000)});await settle();
  tree=h.render();assert.doesNotMatch(JSON.stringify(tree),/Previous shift · saved/);
  setArchiveWork(async()=>null);nodes(tree).find(n=>n.props.accessibilityLabel==='Read previous shift summary')!.props.onPress();
  await settle();tree=h.render();assert.match(JSON.stringify(tree),/No saved shift summary/);h.dispose();
});

test('closing diagnostics cancels a pending archived read without extra background polling',async()=>{
  const {h,setArchiveWork,archiveReads}=harness();h.render();h.effects();let tree=openDiagnostics(h);
  let resolve!:(value:any)=>void;setArchiveWork(()=>new Promise(done=>{resolve=done;}));
  nodes(tree).find(n=>n.props.accessibilityLabel==='Read previous shift summary')!.props.onPress();
  nodes(tree).find(n=>n.props.accessibilityRole==='button'&&n.props.accessibilityState?.expanded===true)!.props.onPress();
  h.render();h.effects();resolve({sessionId:'old',recordedAt:iso(1000),capture:diagnostics(1000,1000)});await settle();
  tree=openDiagnostics(h);assert.doesNotMatch(JSON.stringify(tree),/Previous shift · saved/);
  assert.equal(archiveReads(),1);h.dispose();
});

test('previous-shift upload UI distinguishes unknown outcome, failure and acknowledged recovery',async()=>{
  const {h,setArchiveWork}=harness();h.render();h.effects();let tree=openDiagnostics(h);
  let upload=recordUploadDiagnostic(null,'old',{kind:'attempt',at:iso(2000)});
  setArchiveWork(async()=>({sessionId:'old',recordedAt:iso(3000),capture:diagnostics(3000,3000),upload}));
  const load=async()=>{nodes(tree).find(n=>n.props.accessibilityLabel==='Read previous shift summary')!.props.onPress();await settle();tree=h.render();return JSON.stringify(tree);};
  assert.match(await load(),/Attempt started; outcome not recorded/);
  upload=recordUploadDiagnostic(JSON.stringify(upload),'old',{kind:'failed',at:iso(1000),code:'local_ack_failed'});
  assert.match(await load(),/Server replied; local acknowledgement failed/);
  upload=recordUploadDiagnostic(JSON.stringify(upload),'old',{kind:'acknowledged',at:iso(0),committedAt:iso(0),accepted:3,rejected:1});
  const recovered=await load();assert.match(recovered,/Server acknowledgement recorded/);assert.match(recovered,/Acknowledged points:/);
  assert.doesNotMatch(recovered,/local acknowledgement failed|Upload history not recorded/);assert.match(recovered,/not a complete gap timeline/);h.dispose();
});

test('checked-out employee still sees pending uploads and oldest saved age without opening diagnostics',async()=>{
  const {h,setNativeTask,setPending}=harness({active:false});setNativeTask(false);setPending(3,iso(7200000));
  h.render();await h.panel.refresh();const tree=h.render();h.effects();
  assert.match(h.panel.detail,/3 saved route points waiting to upload/);assert.match(h.panel.detail,/Oldest: 2h/);
  assert.match(JSON.stringify(tree),/Pending upload/);assert.equal(h.panel.snapshot.activeSession,false);
  assert.deepEqual([...h.intervalDurations.values()],[15000]);
  setPending(0,null);await h.panel.refresh();const recovered=h.render();h.effects();
  assert.doesNotMatch(JSON.stringify(recovered),/Pending upload/);assert.match(h.panel.detail,/starts when you check in/);
  assert.deepEqual([...h.intervalDurations.values()],[60000]);h.dispose();
});

test('employee queue age labels expose future clocks and readable multi-day backlog',async()=>{
  const {h,setPending,setNativeTask}=harness({active:false});setNativeTask(false);
  setPending(1,iso(-3600000));h.render();await h.panel.refresh();h.render();
  assert.match(h.panel.detail,/Oldest: Future timestamp/);assert.doesNotMatch(h.panel.detail,/0s ago/);
  setPending(1,iso(26*3600000));await h.panel.refresh();h.render();
  assert.match(h.panel.detail,/Oldest: 1d 2h ago/);h.dispose();
});

test('new shift never displays legacy or another session GPS/heartbeat/ack timestamps',async()=>{
  const {h,state,db,setSession}=harness();
  for(const key of ['last_captured_at','last_heartbeat_sent_at','last_server_acknowledged_at'])state.set(key,iso(1000));
  state.set('last_heartbeat_receipt',JSON.stringify({sessionId:'old',at:iso(1000)}));
  state.set('last_server_acknowledgement',JSON.stringify({sessionId:'old',at:iso(1000)}));
  h.render();await h.panel.refresh();h.render();
  assert.equal(h.panel.snapshot.lastCapturedAt,null);assert.equal(h.panel.snapshot.lastHeartbeatAt,null);assert.equal(h.panel.snapshot.lastAcknowledgedAt,null);
  db.getLastPoint=async(id:string)=>({capturedAt:id==='session'?iso(2000):null});
  state.set('last_heartbeat_receipt',JSON.stringify({sessionId:'session',at:iso(1000)}));
  await h.panel.refresh();h.render();assert.equal(h.panel.snapshot.lastHeartbeatAt,iso(1000));
  db.getLastPoint=async()=>{setSession('next');return {capturedAt:iso(2000)};};
  await h.panel.refresh();h.render();assert.equal(h.panel.snapshot.lastCapturedAt,null);assert.match(h.panel.snapshot.error,/Shift changed/);
});

test('partial offline health remains explicit and does not call an unverified historical producer orphaned',async()=>{
  const {h,setHistoryPending}=harness({active:false});setHistoryPending(true);
  h.render();await h.panel.refresh();const tree=h.render();
  assert.match(JSON.stringify(tree),/Current-account data shown/);
  assert.equal(h.panel.trackingHealthy,false);assert.doesNotMatch(h.panel.detail,/without an active local shift/);
});

test('employee health distinguishes checking, unknown registration and unexpected idle registration',async()=>{
  const {h,setLookupFailure}=harness({active:false});h.render();
  assert.match(h.panel.title,/Checking/);
  setLookupFailure(true);await h.panel.refresh();h.render();
  assert.equal(h.panel.snapshot.nativeTask,null);assert.equal(h.panel.trackingHealthy,false);
  assert.match(h.panel.detail,/could not be checked/);
  setLookupFailure(false);await h.panel.refresh();h.render();
  assert.equal(h.panel.trackingHealthy,false);assert.match(h.panel.detail,/without an active local shift/);
});

test('overlapping employee health refreshes share work and late background replies cannot replace the snapshot',async()=>{
  const {h,reads,setReadWork}=harness();let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});setReadWork(()=>gate);
  h.render();h.effects();const first=h.panel.refresh();await new Promise(resolve=>setImmediate(resolve));
  await Promise.all(Array.from({length:8},()=>h.panel.refresh()));assert.equal(reads(),1);
  h.background('background');release();await first;h.render();
  assert.equal(h.panel.snapshot.observedAt,0);
  h.background('active');await new Promise(resolve=>setImmediate(resolve));h.render();
  assert.equal(reads(),2);assert.ok(h.panel.snapshot.observedAt>0);h.dispose();
});

test('idle account health keeps telemetry available on demand and retains unknown-registration warning',async()=>{
  const {h,setNativeTask,setLookupFailure}=harness({active:false});setNativeTask(false);
  h.render();await h.panel.refresh();
  let tree=h.render();assert.equal(h.panel.trackingHealthy,true);
  const text=(value:any)=>JSON.stringify(value);
  assert.doesNotMatch(text(tree),/Last GPS/);
  nodes(tree).find(n=>n.props.accessibilityState?.expanded===false)!.props.onPress();
  tree=h.render();assert.match(text(tree),/Last GPS/);assert.match(text(tree),/Server acknowledgement/);
  setLookupFailure(true);await h.panel.refresh();tree=h.render();
  assert.match(text(tree),/could not be checked/);assert.equal(h.panel.trackingHealthy,false);
});

test('verified idle employee health schedules one read per minute and restores fast checks for uncertainty or an active shift',async()=>{
  const options={active:false,focused:true};const {h,setNativeTask,setHistoryPending}=harness(options);setNativeTask(false);
  h.render();await h.panel.refresh();h.render();h.effects();
  assert.deepEqual([...h.intervalDurations.values()],[60000]);
  setHistoryPending(true);await h.panel.refresh();h.render();h.effects();
  assert.deepEqual([...h.intervalDurations.values()],[15000]);
  setHistoryPending(false);options.active=true;setNativeTask(true);
  await h.panel.refresh();h.render();h.effects();
  assert.deepEqual([...h.intervalDurations.values()],[15000]);
  options.focused=false;h.render();h.effects();assert.equal(h.intervals.size,0);
  h.dispose();
});

test('employee setup does not call a registered task with stale callbacks healthy and offers attendance review',async()=>{
  const {h,opened}=harness();h.render();await h.panel.refresh();const tree=h.render();
  assert.equal(h.panel.trackingHealthy,false);assert.match(h.panel.title,/attention/);
  const action=nodes(tree).find(n=>n.props.accessibilityLabel==='Open attendance to review tracking');
  assert(action);action.props.onPress();assert.deepEqual(opened,['/(tabs)/attendance']);
  assert.equal(h.panel.snapshot.pending,0);
});

test('employee health recovers with fresh evidence without creating another GPS subscription',async()=>{
  const {h,setDiagnostics,setNativeTask}=harness();h.render();await h.panel.refresh();h.render();
  setDiagnostics(diagnostics(1000,1000));await h.panel.refresh();const tree=h.render();
  assert.equal(h.panel.trackingHealthy,true);assert.equal(h.panel.title,'Location updates received');
  assert.equal(nodes(tree).some(n=>n.props.accessibilityLabel==='Open attendance to review tracking'),false);
  setNativeTask(false);await h.panel.refresh();h.render();
  assert.equal(h.panel.trackingHealthy,false);assert.match(h.panel.detail,/not registered/);
});

test('employee health avoids background reads and never shows a previous account snapshot',async()=>{
  const {h,reads}=harness();h.render();await h.panel.refresh();h.render();assert.equal(reads(),1);
  h.background('background');await h.panel.refresh();assert.equal(reads(),1);
  h.auth.user={...h.auth.user,id:'other'};h.render();assert.equal(h.panel.snapshot.activeSession,false);
  assert.equal(h.panel.snapshot.diagnostics,null);
});

test('idle preview and unavailable native runtimes never claim tracking setup is ready',async()=>{
  for (const expoGo of [true,false]) {
    const {h}=harness({expoGo,backgroundCapable:false,active:false});
    h.render();await h.panel.refresh();h.render();
    assert.equal(h.panel.trackingHealthy,false);
    assert.doesNotMatch(h.panel.title,/setup ready/);
    assert.match(h.panel.detail,/development or production app/);
    if(expoGo) assert.match(h.panel.title,/Expo Go/);
  }
});
