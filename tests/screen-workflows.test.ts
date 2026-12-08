import assert from 'node:assert/strict';
import test from 'node:test';
import { screenHarness, nodes } from './helpers/screen-harness';

const people=Array.from({length:200},(_,i)=>({id:String(i+10),name:'Person '+i,email:'person'+i+'@example.test',role:'employee',companyId:'office'}));
const shift={active:true,startTime:'09:00',endTime:'18:00',workingDays:[1,2,3,4,5,6],checkInReminderMinutes:15,checkoutReminderMinutes:10,autoCloseMinutes:120};
const companies=[{id:'office',name:'Office A',attendanceShift:shift},{id:'other',name:'Office B',attendanceShift:{...shift,startTime:'10:00'}}];
const defaults=()=>({getAdminAccessRequests:async()=>[],getCompanyProfilesRemote:async()=>companies,getUsersRemote:async()=>people,
  getAdminAutoCheckoutPoliciesRemote:async()=>({}),getAdminTrackingPoliciesRemote:async()=>({}),getCompanyGeofences:async(_id:string)=>[],
  getFieldVisitAssignments:async(_scope:any)=>[],getAttendanceStatus:async()=>({active:null})});
const access=(api:Record<string,any>)=>screenHarness('components/EmployeeAccessPanel.tsx','EmployeeAccessPanel','  return (\n    <View style={[styles.panel',
  'load,loadGeofences,setExpandedEmployee,setEmployeeSearch,setTrackingDrafts,trackingDrafts,managedEmployees,geofencesError,geofences,employees,error,companies,requests,confirmDeleteEmployee,confirmResetEmployeeSession',api);
const workspace=(api:Record<string,any>)=>screenHarness('components/AdminCompanySetupPanel.tsx','AdminCompanySetupPanel','  return (\n    <View',
  'loadCompanies,editCompany,resetForm,saveCompany,applyCurrentLocation,setName,setSelectedLocation,editingCompanyId,selectedLocation,attendanceShift,formError,editReady,name,setWorkspaceListOpen',api);
const visits=(api:Record<string,any>)=>screenHarness('app/(tabs)/field-visits.tsx','FieldVisitsScreen','  if (placePickerOpen && supervisor)',
  'reload,assignVisit,assignments,employees,loadError,setAssignmentFormOpen,setEmployeeSearch,setSelectedPlace,setSelectedEmployeeId,setSelectedEmployeeCompanyId',api);
const deferred=()=>{let resolve!:(value:any)=>void,reject!:(error:Error)=>void;const promise=new Promise<any>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};

test('workspace summary hides rows initially and collapse preserves an open workspace draft', async () => {
  const h = workspace(defaults()); h.render(); await h.panel.loadCompanies();
  const edits = (tree:any) => nodes(tree).filter(node => /^Edit /.test(node.props?.accessibilityLabel || ''));
  assert.equal(edits(h.render()).length, 0);
  const summary = nodes(h.render()).find(node => node.props.accessibilityLabel === 'Show workspaces');
  assert.equal(summary.props.accessibilityState.expanded, false);
  summary.props.onPress(); assert.equal(edits(h.render()).length, 2);
  await h.panel.editCompany(companies[0]); h.render(); h.panel.setName('Unsaved workspace');
  h.panel.setWorkspaceListOpen(false); h.render();
  assert.equal(h.panel.name, 'Unsaved workspace'); assert.equal(h.panel.editingCompanyId, companies[0].id);
  h.panel.setWorkspaceListOpen(true); assert.equal(edits(h.render()).length, 2);
});

test('access renders bounded searchable summaries, keeps drafts on collapse, and loads offices only on demand',async()=>{
  let geoCalls=0;const api={...defaults(),getCompanyGeofences:async()=>{geoCalls++;return [];}};
  const h=access(api);h.render();await h.panel.load();
  assert.equal(geoCalls,0);assert(nodes(h.render()).filter(node=>node.type==='Pressable').length<40);
  h.panel.setEmployeeSearch('Person 199');h.render();h.panel.setExpandedEmployee('209');
  assert.equal(nodes(h.render()).filter(node=>node.props.accessibilityRole==='switch').length,2);
  h.panel.setTrackingDrafts({'209':false});h.panel.setExpandedEmployee(null);h.render();h.panel.setExpandedEmployee('209');h.render();
  assert.equal(h.panel.trackingDrafts['209'],false);await h.panel.loadGeofences();assert.equal(geoCalls,2);
  api.getCompanyGeofences=async()=>{throw Error('offline');};await h.panel.loadGeofences();h.render();assert.match(h.panel.geofencesError,/Retry/);
});

test('access self-filter uses canonical ID and does not hide a distinct account sharing admin email',async()=>{
  const api={...defaults(),getUsersRemote:async()=>[{id:'dolibarr_1',email:'admin@example.test'},{id:'77',email:'admin@example.test'}]};
  const h=access(api);h.render();await h.panel.load();h.render();assert.deepEqual(Array.from(h.panel.managedEmployees,(row:any)=>row.id),['77']);
});

test('access ignores an old load after unmount',async()=>{
  const wait=deferred(),h=access({...defaults(),getUsersRemote:()=>wait.promise});h.render();h.effects();const pending=h.panel.load();h.dispose();
  wait.resolve(people);await pending;h.render();assert.equal(h.panel.employees.length,0);
});

test('workspace-triggered people refresh preserves unsaved access edits',async()=>{
  let reads=0;const h=access({...defaults(),getUsersRemote:async()=>{reads++;return people;}});
  h.render();h.effects();await h.timers();await new Promise(resolve=>setImmediate(resolve));h.render();
  h.panel.setTrackingDrafts({'10':false});h.props.refreshToken=1;h.render();h.effects();await h.timers();await new Promise(resolve=>setImmediate(resolve));h.render();
  assert.equal(reads,2);assert.equal(h.panel.trackingDrafts['10'],false);
});

test('workspace edits ignore late earlier geofences and cancelled edits; failed reads cannot populate an editable form',async()=>{
  const wait=deferred();const h=workspace({...defaults(),getCompanyGeofences:async(id:string)=>id==='office'?wait.promise:[{id:'b-zone',latitude:20,longitude:70,name:'B'}]});
  h.render();const old=h.panel.editCompany(companies[0]);await h.panel.editCompany(companies[1]);h.render();
  wait.resolve([{id:'a-zone',latitude:10,longitude:60,name:'A'}]);await old;h.render();
  assert.equal(h.panel.editingCompanyId,'other');assert.equal(h.panel.selectedLocation.latitude,20);assert.equal(h.panel.attendanceShift.startTime,'10:00');
  const cancelled=deferred();const c=workspace({...defaults(),getCompanyGeofences:()=>cancelled.promise});c.render();const pending=c.panel.editCompany(companies[0]);c.panel.resetForm();cancelled.resolve([]);await pending;c.render();assert.equal(c.panel.editingCompanyId,null);
  const f=workspace({...defaults(),getCompanyGeofences:async()=>{throw Error('offline');}});f.render();await f.panel.editCompany(companies[0]);f.render();assert.equal(f.panel.editReady,false);assert.match(f.panel.formError,/offline/);
});

test('workspace partial failure retains created ID for retry and coalesces double-tapped save',async()=>{
  let creates=0,updates=0,fail=true;const wait=deferred();let saved:any;
  const h=workspace({...defaults(),getCompanyProfilesRemote:async()=>saved?[saved]:[],
    createCompanyProfileRemote:async(payload:any)=>{creates++;await wait.promise;return saved={...payload,id:'new-office'};},
    updateCompanyProfileRemote:async(id:string,payload:any)=>{updates++;return saved={...payload,id};},
    createGeofence:async()=>{if(fail)throw Error('office write failed');},updateGeofence:async()=>{if(fail)throw Error('office write failed');}});
  h.render();h.panel.setName('New Office');h.panel.setSelectedLocation({label:'Office',latitude:20,longitude:70});h.render();
  const first=h.panel.saveCompany();await h.panel.saveCompany();assert.equal(creates,1);wait.resolve(null);await first;h.render();
  assert.equal(h.panel.editingCompanyId,'new-office');assert.match(h.panel.formError,/Workspace saved.*Retry Save/);
  fail=false;await h.panel.saveCompany();h.render();assert.equal(creates,1);assert.equal(updates,1);assert.equal(h.panel.formError,'');
});

test('visits hides the assignment form, bounds searchable assignees and caches only matching-scope rosters',async()=>{
  let rosters=0;const h=visits({...defaults(),getUsersRemote:async()=>{rosters++;return people;}});h.render();await h.panel.reload();
  assert.equal(nodes(h.render()).filter(node=>node.type==='TextInput').length,0);
  h.panel.setAssignmentFormOpen(true);assert.equal(nodes(h.render()).filter(node=>node.props.accessibilityRole==='radio').length,25);
  h.panel.setEmployeeSearch('Person 199');assert.equal(nodes(h.render()).filter(node=>node.props.accessibilityRole==='radio').length,1);
  await h.panel.reload();assert.equal(rosters,1);await h.panel.reload(true,true);assert.equal(rosters,2);
  h.auth.company={id:'other'};h.render();await h.panel.reload();assert.equal(rosters,3);
});

test('employee visit queue bounds initial rows, searches all visits and preserves rows on offline refresh', async () => {
  const rows = Array.from({length:200}, (_,i) => ({assignmentId:`visit-${i}`, employeeId:'1', companyId:'office',
    placeName:`Stop ${i}`, placeAddress:`Street ${i}`, notes:i===199 ? 'Side entrance' : '',
    scheduledDate:'2026-12-03', scheduledTime:'10:00', status:'pending', queueOrder:i+1}));
  let fail=false, rosters=0, gps=0;
  const h=visits({...defaults(), getUsersRemote:async()=>{rosters++;return people;},
    getFieldVisitAssignments:async()=>{if(fail)throw Error('offline');return rows;},
    locationService:{getCurrentPositionWithTimeout:async()=>{gps++;throw Error('unexpected passive GPS');}}});
  h.auth.user.role='employee';h.render();await h.panel.reload();
  const visitRows=()=>nodes(h.render()).filter(n=>n.props.accessibilityLabel?.startsWith('Open visit to '));
  assert.equal(visitRows().length,25);
  const more=nodes(h.render()).find(n=>n.type==='Pressable' && JSON.stringify(n.children).includes('Show more visits'))!;
  more.props.onPress();assert.equal(visitRows().length,50);
  const search=()=>nodes(h.render()).find(n=>n.props.accessibilityLabel==='Search visits')!;
  search().props.onChangeText('Side entrance');assert.equal(visitRows().length,1);
  assert.equal(visitRows()[0].props.accessibilityLabel,'Open visit to Stop 199');
  search().props.onChangeText('Missing stop');assert.equal(visitRows().length,0);
  assert.match(JSON.stringify(h.render()),/No matching visits/);
  nodes(h.render()).find(n=>n.props.accessibilityLabel==='Clear visit search')!.props.onPress();
  assert.equal(visitRows().length,25);
  fail=true;await h.panel.reload(true);assert.equal(visitRows().length,25);
  assert.match(JSON.stringify(h.render()),/Showing previously loaded visits/);
  assert.equal(rosters,0);assert.equal(gps,0);
});

test('employee empty visit queue keeps attendance independent and does not claim empty on failure', async () => {
  let fail=false;
  const h=visits({...defaults(),getFieldVisitAssignments:async()=>{if(fail)throw Error('offline');return [];}});
  h.auth.user.role='employee';h.render();await h.panel.reload();
  assert.match(JSON.stringify(h.render()),/Attendance is available from the menu/);
  fail=true;await h.panel.reload(true);
  assert.match(JSON.stringify(h.render()),/Could not refresh visits/);
  assert.doesNotMatch(JSON.stringify(h.render()),/No pending visits/);
});

test('visits ignores old workspace responses, shows refresh errors and stops hidden/background clock work',async()=>{
  const wait=deferred();let fail=false;const h=visits({...defaults(),getFieldVisitAssignments:async(options:any)=>{
    if(fail)throw Error('offline');return options.companyId==='office'?wait.promise:[{assignmentId:'new-workspace',status:'pending',scheduledDate:'2026-12-02',scheduledTime:'10:00'}];}});
  h.auth.user.role='manager';h.render();h.effects();assert.equal(h.intervals.size,1);
  h.background('background');assert.equal(h.intervals.size,0);h.background('active');assert.equal(h.intervals.size,1);
  const old=h.panel.reload();h.auth.company={id:'other'};h.render();h.effects();await h.panel.reload();
  wait.resolve([{assignmentId:'old-workspace'}]);await old;h.render();assert.equal(h.panel.assignments[0].assignmentId,'new-workspace');
  fail=true;await h.panel.reload(true);h.render();assert.equal(h.panel.loadError,'offline');assert.equal(h.panel.assignments[0].assignmentId,'new-workspace');
  h.focus(false);h.render();h.effects();assert.equal(h.intervals.size,0);
});

test('workspace save does not continue office writes after account-panel disposal',async()=>{
  const wait=deferred();let officeWrites=0;
  const h=workspace({...defaults(),createCompanyProfileRemote:()=>wait.promise,createGeofence:async()=>{officeWrites++;},updateGeofence:async()=>{officeWrites++;}});
  h.render();h.effects();h.panel.setName('Draft');h.panel.setSelectedLocation({label:'Office',latitude:20,longitude:70});h.render();
  const pending=h.panel.saveCompany();h.dispose();wait.resolve({id:'new',attendanceShift:shift});await pending;assert.equal(officeWrites,0);
});

test('late GPS selection cannot replace the office of a subsequently opened workspace',async()=>{
  const wait=deferred(),entered=deferred();
  const h=workspace({...defaults(),getCompanyGeofences:async()=>[{id:'b-zone',latitude:20,longitude:70,name:'B'}],
    locationService:{requestLocationPermissionBundle:async()=>({foreground:true}),ensureLocationServicesEnabled:async()=>true},
    location:{Accuracy:{High:1},getCurrentPositionAsync:()=>{entered.resolve(null);return wait.promise;}}});
  h.render();const gps=h.panel.applyCurrentLocation();await entered.promise;await h.panel.editCompany(companies[1]);
  wait.resolve({coords:{latitude:1,longitude:2,accuracy:5}});await gps;h.render();assert.equal(h.panel.selectedLocation.latitude,20);
});

test('visit assignment coalesces double taps and ignores completion after workspace change',async()=>{
  const wait=deferred();let writes=0,reads=0;
  const h=visits({...defaults(),createFieldVisitAssignment:async()=>{writes++;return wait.promise;},getFieldVisitAssignments:async()=>{reads++;return [];}});
  h.render();h.panel.setSelectedPlace({placeId:'fixture',name:'Fixture',latitude:20,longitude:70});h.panel.setSelectedEmployeeId('10');h.panel.setSelectedEmployeeCompanyId('office');h.render();
  const pending=h.panel.assignVisit();await h.panel.assignVisit();assert.equal(writes,1);
  h.auth.company={id:'other'};h.render();wait.resolve({});await pending;assert.equal(reads,0);
});


test('account reset confirmation deduplicates double taps and retains the same request ID after an uncertain response', async () => {
  const calls:any[]=[]; const buttons:any[]=[]; let fail=true;
  const wait=deferred();
  const h=access({...defaults(),alert:(_title:any,_message:any,choices:any)=>{ if(choices)buttons.push(choices[1]); },
    resetUserSessionRemote:async(id:any,payload:any)=>{ calls.push({id,...payload}); await wait.promise; if(fail)throw Error('Connection lost'); }});
  h.render();h.panel.confirmResetEmployeeSession(people[0]);
  const first=buttons[0].onPress(), second=buttons[0].onPress(); await second;
  assert.equal(calls.length,1);wait.resolve(undefined);await first;
  h.render();h.panel.confirmResetEmployeeSession(people[0]);fail=false;await buttons[1].onPress();
  assert.equal(calls.length,2);assert.equal(calls[0].requestId,calls[1].requestId);
  h.render();h.panel.confirmResetEmployeeSession(people[0]);await buttons[2].onPress();
  assert.notEqual(calls[2].requestId,calls[1].requestId);
});


test('malformed remote access snapshots show a retry error without poisoning the rendered roster or drafts', async () => {
  for (const change of [
    {getCompanyProfilesRemote:async()=>null},
    {getCompanyProfilesRemote:async()=>[{id:'office',name:'A'},{id:'office',name:'B'}]},
    {getAdminAccessRequests:async()=>({items:[]})},
    {getUsersRemote:async()=>[{id:'10',name:{unexpected:'object'}}]},
  ]) {
    const api:any=defaults(), h=access(api);h.render();await h.panel.load();h.render();
    h.panel.setTrackingDrafts({'10':false});h.render();Object.assign(api,change);
    await h.panel.load();assert.doesNotThrow(()=>h.render());
    assert(h.panel.error);assert.equal(h.panel.employees.length,200);assert.equal(h.panel.companies.length,2);
    assert.equal(h.panel.trackingDrafts['10'],false);
  }
});


test('Account sibling panels have distinct keys while retaining drafts across refresh and resetting on workspace change', () => {
  const h=screenHarness('app/(tabs)/account.tsx','default','  return (\n    <AppCanvas>','setAccessPanelVersion',{
    adapters:{
      '../../components/AppCanvas':{AppCanvas:'AppCanvas'},
      '../../components/AdminCompanySetupPanel':{AdminCompanySetupPanel:'WorkspacePanel'},
      '../../components/EmployeeAccessPanel':{EmployeeAccessPanel:'AccessPanel'},
      '../../components/DrawerToggleButton':{DrawerToggleButton:'DrawerToggle'},
      '@/components/TrackingHealthSetup':{TrackingHealthSetup:'TrackingHealth'},
    },
  });
  const panels=()=>nodes(h.render()).filter(node=>['WorkspacePanel','AccessPanel'].includes(node.type));
  const initial=panels();assert.equal(initial.length,2);assert.notEqual(initial[0].props.key,initial[1].props.key);
  h.panel.setAccessPanelVersion(1);const refreshed=panels();
  assert.deepEqual(refreshed.map(node=>node.props.key),initial.map(node=>node.props.key));
  assert.equal(refreshed[1].props.refreshToken,1);
  h.auth.company.id='other';assert(panels().every((node,i)=>node.props.key!==initial[i].props.key));
  h.auth.user={id:'employee',role:'employee',name:'Employee with a long display name',email:'long.employee.address@example.test'};
  h.auth.company={id:'other',name:'Workspace with a long readable name',primaryBranch:'Remote branch'};
  const employeeNodes=nodes(h.render());
  for(const value of [h.auth.user.name,h.auth.user.email]){
    const label=employeeNodes.find(node=>node.type==='Text' && node.children.includes(value));
    assert(label);assert.equal(label.props.numberOfLines,undefined);
  }
  assert(employeeNodes.some(node=>node.type==='Text' && node.children.includes('Account')));
  assert(employeeNodes.some(node=>node.type==='TrackingHealth'));
});
