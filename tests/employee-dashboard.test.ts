import assert from 'node:assert/strict';
import test from 'node:test';
import { screenHarness, nodes } from './helpers/screen-harness';

const text = (tree:any):string => typeof tree==='string' ? tree : Array.isArray(tree) ? tree.map(text).join(' ') : tree?.children ? text(tree.children) : '';
function overview(props:Record<string,unknown>={}) {
  let opened=0;
  const h=screenHarness('components/EmployeeAttendanceOverview.tsx','EmployeeAttendanceOverview','  return <View','status, sync');
  Object.assign(h.props,{loaded:true,checkedInAt:null,office:'Long workspace name with multiple words and a full office address',recordCount:0,syncedAt:'09:31 AM IST',error:false,onAttendance:()=>{opened++;}},props);
  return {h,opened:()=>opened};
}
test('employee overview preserves long office/status labels and provides one attendance action',()=>{
  const {h,opened}=overview({checkedInAt:'09:00 AM IST'});const tree=h.render();
  assert.match(text(tree),/Checked in since 09:00 AM IST/);assert.match(text(tree),/full office address/);
  const button=nodes(tree).find(n=>n.type==='Pressable');assert.equal(text(button),'Check out');button.props.onPress();assert.equal(opened(),1);
  assert.equal(nodes(tree).filter(n=>n.type==='Text').some(n=>n.props.numberOfLines||n.props.allowFontScaling===false),false);
});
test('loading, saved and failed refresh states never claim live or server-confirmed attendance',()=>{
  for(const props of [{loaded:false,syncedAt:null},{syncedAt:'Cached'},{error:true}]) {
    const {h}=overview(props);const contents=text(h.render());
    assert.doesNotMatch(contents,/Live|Confirmed server/);
    assert.match(contents,props.loaded===false ? /Checking attendance/ : props.error ? /Refresh needed/ : /Saved attendance/);
  }
});
function dashboard() {
  const routes:string[]=[];
  const h=screenHarness('app/(tabs)/index.tsx','default','  return (\n    <AppCanvas>','refreshGate, scope, refresh, hydrateFromCache',{
    getAttendanceStatus:async()=>({records:[],active:null}),
    adapters:{
      '@expo/vector-icons':{Ionicons:'Icon'},'@/components/AppCanvas':{AppCanvas:'Canvas'},
      '@/components/DrawerToggleButton':{DrawerToggleButton:'Drawer'},
      '@/components/EmployeeAttendanceOverview':{EmployeeAttendanceOverview:'EmployeeOverview'},
      '@/lib/storage':{getAttendance:async()=>[]},
      'expo-router':{useIsFocused:()=>true,router:{push:(route:string)=>routes.push(route)}},
    },
  });
  h.auth.user.role='employee';
  return {h,routes};
}
test('dashboard employee branch replaces duplicate metrics and opens attendance without a mutation',async()=>{
  const {h,routes}=dashboard();h.render();h.panel.refreshGate.current.select(h.panel.scope);await h.panel.refresh(true);
  const tree=h.render(),card=nodes(tree).find(n=>n.type==='EmployeeOverview');assert(card);assert.equal(card.props.loaded,true);
  card.props.onAttendance();assert.deepEqual(routes,['/(tabs)/attendance']);
  assert.doesNotMatch(text(tree),/Current Status|Sync Health|Office zone/);
  h.auth.user.role='manager';assert.equal(nodes(h.render()).some(n=>n.type==='EmployeeOverview'),false);
});
test('dashboard waiting state does not pretend no attendance exists and account switches clear its summary',async()=>{
  const {h}=dashboard();assert.match(text(h.render()),/Loading attendance/);
  h.panel.refreshGate.current.select(h.panel.scope);await h.panel.refresh(true);h.render();
  h.auth.user={...h.auth.user,id:'second'};const tree=h.render();
  assert.equal(nodes(tree).find(n=>n.type==='EmployeeOverview').props.loaded,false);assert.match(text(tree),/Loading attendance/);
});
