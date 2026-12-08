import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';

async function attendanceRuntime(data = new Map<string,string>()) {
  const tasks = new Map<string, (event:any)=>Promise<void>>();
  let stops=0, checkouts=0, checkedIn=true, stopFailure=false;
  let runtime:any;
  const mocks:any = {
    'expo-task-manager': { defineTask:(name:string,callback:any)=>tasks.set(name,callback),isAvailableAsync:async()=>true },
    'expo-location': { Accuracy:{High:4},GeofencingEventType:{Enter:1,Exit:2},getForegroundPermissionsAsync:async()=>({granted:true}),
      getBackgroundPermissionsAsync:async()=>({granted:true}),hasStartedGeofencingAsync:async()=>false,hasStartedLocationUpdatesAsync:async()=>false,
      stopGeofencingAsync:async()=>{},stopLocationUpdatesAsync:async()=>{},startGeofencingAsync:async()=>{},startLocationUpdatesAsync:async()=>{} },
    'expo-constants': {appOwnership:'standalone'},'react-native':{Platform:{OS:'android'}},
    '@react-native-async-storage/async-storage': {getItem:async(key:string)=>data.get(key)||null,setItem:async(key:string,value:string)=>{data.set(key,value);},removeItem:async(key:string)=>{data.delete(key);}},
    './storage': {getApiToken:async()=>'fixture',getCurrentUser:async()=>({id:'employee',name:'Fixture'}),getOrCreateDeviceId:async()=>'device',
      addAttendance:async()=>{},setCheckedIn:async(value:boolean)=>{checkedIn=value;}},
    './attendance-api': {getCachedAutoCheckoutPolicy:async()=>({enabled:true}),getMyAutoCheckoutPolicyRemote:async()=>({enabled:true}),
      enqueueAttendanceAction:async(_type:string,payload:any)=>payload,removeQueuedAttendanceAction:async()=>{},isAutoCheckoutDisabledError:()=>false,
      attendanceCheckOut:async()=>{checkouts++;return {id:'checkout',type:'checkout'};}},
    './attendance-notifications': {notifyAutoCheckoutSynced:async()=>{},notifyAutoCheckoutPending:async()=>{},notifyCheckInAvailable:async()=>{}},
    './location-service': {getVerifiedLocationEvidence:async()=>null},
    './field-tracking/attendance-lifecycle': {stopFieldTrackingForCheckOut:async(_owner:string,attendanceId?:string)=>{
      stops++;if(stopFailure)throw Error('fixture tracker stop failed');
      // Tracker stop calls back into this serialized attendance watchdog handoff.
      await runtime.resumeAttendanceWatchdogAfterFieldTracking();
      return attendanceId;
    }},
  };
  mocks['@/lib/storage']=mocks['./storage'];
  const compiled=await build({entryPoints:['lib/attendance-background.ts'],bundle:true,write:false,platform:'node',format:'cjs',supported:{'dynamic-import':false},plugins:[{name:'adapters',setup(builder){builder.onResolve({filter:/.*/},args=>args.path in mocks?{path:args.path,external:true}:undefined);}}]});
  const module={exports:{} as any};
  runInNewContext(compiled.outputFiles[0].text,{module,exports:module.exports,Date,Promise,Error,setTimeout,clearTimeout,__DEV__:false,
    console:{warn:()=>{}},require:(name:string)=>{if(!(name in mocks))throw Error('Unexpected '+name);return mocks[name];}});
  runtime=module.exports;
  const seed=()=>data.set('@attendance_background_session_v2',JSON.stringify({
    active:{id:'night-shift',userId:'employee',deviceId:'device',timestamp:'2026-12-03T15:30:00Z'},
    zone:{id:'office',latitude:23,longitude:72,radiusMeters:500,isActive:true},pendingExit:true,
    confirmedExit:{requestId:'auto_exit_night-shift',userId:'employee',activeAttendanceId:'night-shift',capturedAtClient:'2026-12-04T00:40:00Z'},
  }));
  return {runtime,data,tasks,seed,location:mocks['expo-location'],counts:()=>({stops,checkouts,checkedIn}),failStop:(value:boolean)=>{stopFailure=value;}};
}

test('overnight geofence checkout finishes both queues before native task completion', {timeout:2000}, async()=>{
  const h=await attendanceRuntime();h.seed();
  await h.runtime.retryPendingAttendanceExit();
  assert.deepEqual(h.counts(),{stops:1,checkouts:1,checkedIn:false});
  await h.runtime.resumeAttendanceWatchdogAfterFieldTracking();
});

test('failed tracker stop survives a restarted JS runtime without resubmitting attendance', {timeout:2000}, async()=>{
  const h=await attendanceRuntime();h.seed();h.failStop(true);await h.runtime.retryPendingAttendanceExit();
  assert.equal(h.counts().checkouts,1);
  const restarted=await attendanceRuntime(h.data);await restarted.runtime.retryPendingAttendanceExit();
  assert.equal(restarted.counts().stops,1);assert.equal(restarted.counts().checkouts,0);
});

test('watchdog handoff rejects an ineffective stop or unreadable registration instead of claiming ownership',async()=>{
  const h=await attendanceRuntime();let stopCalls=0;
  h.location.hasStartedLocationUpdatesAsync=async()=>true;
  h.location.stopLocationUpdatesAsync=async()=>{stopCalls++;};
  await assert.rejects(h.runtime.suspendAttendanceWatchdogForFieldTracking(),/did not stop/);
  assert.equal(stopCalls,1);assert.equal(h.data.has('@attendance_background_watchdog_suspended_for_field_tracking'),false);
  h.location.hasStartedLocationUpdatesAsync=async()=>{throw Error('native state unavailable');};
  await assert.rejects(h.runtime.suspendAttendanceWatchdogForFieldTracking(),/native state unavailable/);
  assert.equal(h.data.has('@attendance_background_watchdog_suspended_for_field_tracking'),false);
  h.data.set('@attendance_background_watchdog_suspended_for_field_tracking','1');
  await assert.rejects(h.runtime.getAttendanceGeofenceRuntimeStatus(),/native state unavailable/);
});
