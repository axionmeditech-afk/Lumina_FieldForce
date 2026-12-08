import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import * as health from '../lib/field-tracking/live-health';
import * as geo from '../lib/field-tracking/geo';
import * as gapDiagnostics from '../lib/field-tracking/gap-diagnostics';
import { toMumbaiDateKey } from '../lib/ist-time';
import { nodes } from './helpers/screen-harness';

const now = Date.parse('2026-12-03T06:00:00Z');
function harness() {
  const slots:any[] = []; let cursor = 0;
  let clock = now;
  let focused=true, back:(()=>boolean)|undefined, cleanup:(()=>void)|undefined;
  const selectedDates:string[] = [];
  const state:any = {
    employee: { employeeId:'fixture', companyId:'office', name:'Fixture employee', attendanceActive:true,
      trackingActive:true, trackingEnabled:true, status:'live', capturedAt:new Date(now).toISOString(),
      deviceCapturedAt:new Date(now).toISOString(), heartbeatAt:new Date(now).toISOString(), runtimeState:'tracking' },
    employees:[], points:[], attendanceEvents:[], connectionState:'live', serverHealth:{},
    kpis:null, kpiState:'loading', selectedDate:'2026-12-03', calendarMonth:'2026-12', calendarDays:[],
    calendarState:'ready', viewingLive:true, showingDirectory:false, refresh:()=>{}, selectDate:(day:string)=>selectedDates.push(day),
    selectMonth:()=>{}, showDirectory:()=>{state.showingDirectory=true;}, selectEmployee:()=>{},
  };
  const hooks = {
    createElement:(type:any,props:any,...children:any[])=>({type,props:props||{},children}), Fragment:'Fragment',
    useMemo:(work:()=>any)=>work(),
    useCallback:(work:any)=>work,
    useState:(initial:any)=> { const i=cursor++; if(!(i in slots)) slots[i]=initial;
      return [slots[i],(value:any)=>{slots[i]=typeof value==='function'?value(slots[i]):value;}]; },
  };
  const adapters:any = {
    react:hooks,'react-native':{StyleSheet:{create:(s:any)=>s},View:'View',Text:'Text',Pressable:'Pressable',
      BackHandler:{addEventListener:(_event:string,work:()=>boolean)=>{back=work;return {remove:()=>{back=undefined;}};}}},
    'expo-router':{useFocusEffect:(work:()=>void|(()=>void))=>{cleanup?.();cleanup=focused?work()||undefined:undefined;}},
    '../gap-diagnostics':gapDiagnostics,'../live-health':health,'../geo':geo,'../route-gaps':{trackingGaps:()=>[]},
    './useLiveRoute':{useLiveRoute:()=>state},'@/lib/use-visible-clock':{useVisibleClock:()=>clock},
    '@/lib/ist-time':{toMumbaiDateKey},'@/contexts/AuthContext':{useAuth:()=>({company:{id:'office'},user:{role:'admin'}})},
    '../components/BottomSheet':{BottomSheet:'Sheet'},'../components/RouteMap':{RouteMap:'Map'},
    'react-native-safe-area-context':{SafeAreaView:'SafeArea'},
  };
  const module={exports:{} as any};
  const source=readFileSync('lib/field-tracking/admin/AdminScreen.tsx','utf8')+
    '\nmodule.exports.fixture={FieldPerformanceKpis,ExpandableSection,EmployeeRosterCard,formatActivityTime,GapList};';
  runInNewContext(transformSync(source,{loader:'tsx',format:'cjs',jsx:'transform'}).code,{
    module,exports:module.exports,Date,require:(name:string)=>adapters[name]||{},
  });
  return {state,selectedDates,back:()=>back?.()??false,focus:(value:boolean)=>{focused=value;},time:(value:number)=>{clock=value;},render:(name='AdminScreen',props:any={})=>{
    cursor=0;return (module.exports[name]||module.exports.fixture[name])(props);
  }};
}
const text = (tree:any):string => typeof tree==='string' ? tree : Array.isArray(tree) ? tree.map(text).join(' ') : tree?.children ? text(tree.children) : '';

test('tracking details show quick dates and summary first, with calendar explicitly requested',()=>{
  const h=harness(); let tree=nodes(h.render());
  assert.match(tree.find(n=>n.type==='Sheet').props.title,/2026/);
  assert.equal(tree.some(n=>n.props.title==='Choose a date'),false);
  const sheet=tree.find(n=>n.type==='Sheet');
  assert.deepEqual(nodes(sheet.props.actions).filter(n=>n.props.label).map(n=>n.props.label),['Distance','Moving','Stops']);
  tree.find(n=>text(n)==='Yesterday'&&n.type==='Pressable').props.onPress();
  assert.equal(h.selectedDates.at(-1),'2026-12-02');
  tree.find(n=>n.props.accessibilityLabel==='Choose route date').props.onPress();
  tree=nodes(h.render());
  assert.equal(tree.find(n=>n.type==='Sheet').props.expanded,true);
  assert.equal(tree.some(n=>n.props.title==='Choose a date'),true);
  tree.find(n=>n.props.onSelectDate).props.onSelectDate('2026-11-30');
  assert.equal(h.selectedDates.at(-1),'2026-11-30');
  assert.equal(nodes(h.render()).some(n=>n.props.title==='Choose a date'),false);
  nodes(h.render()).find(n=>n.props.onLayout).props.onLayout({nativeEvent:{layout:{height:320}}});
  tree=nodes(h.render());
  assert.equal(tree.find(n=>n.type==='Sheet').props.availableHeight,320);
  assert.equal(tree.find(n=>n.type==='Map').props.availableHeight,undefined);
});

test('cached health ages on the visible clock even without another successful request',()=>{
  const h=harness();
  assert.equal(nodes(h.render()).find(n=>n.type==='Sheet').props.rightLabel,'Loading');
  h.state.kpiState='ready';
  assert.equal(nodes(h.render()).find(n=>n.type==='Sheet').props.rightLabel,'Reporting');
  h.time(now+180_000);
  assert.equal(nodes(h.render()).find(n=>n.type==='Sheet').props.rightLabel,'GPS delayed');
  h.time(now+360_000);
  assert.equal(nodes(h.render()).find(n=>n.type==='Sheet').props.rightLabel,'GPS offline');
  h.state.employee.trackingEnabled=false;
  assert.equal(nodes(h.render()).find(n=>n.type==='Sheet').props.rightLabel,'Tracking off');
  assert.match(text(h.render()),/Tracking off by admin/);
});

test('a long timeline constructs 20 rows per batch and keeps every later row reachable',()=>{
  const h=harness();
  const kpis={activity:Array.from({length:101},(_,id)=>({id:String(id)})),haltSeconds:0,haltCount:0,
    movingSeconds:0,shiftSeconds:0,distanceMetres:0,visitTotal:0,visitCompleted:0,acceptedPoints:0,totalPoints:0};
  const props={kpis,dateLabel:'Fixture date',currentTime:now};
  let tree=nodes(h.render('FieldPerformanceKpis',props));
  assert.equal(tree.filter(n=>n.props.activity).length,20);
  for(let i=0;i<5;i++) {
    tree.find(n=>n.props.accessibilityLabel==='Show more movement and stops').props.onPress();
    tree=nodes(h.render('FieldPerformanceKpis',props));
  }
  assert.equal(tree.filter(n=>n.props.activity).length,101);
  assert.equal(tree.some(n=>n.props.accessibilityLabel==='Show more movement and stops'),false);
});

test('collapsed diagnostics do not mount children and expansion preserves access to them',()=>{
  const h=harness(); const props={title:'Diagnostics',children:{type:'PrivateDetails',props:{},children:[]}};
  let tree=nodes(h.render('ExpandableSection',props));
  assert.equal(tree.some(n=>n.type==='PrivateDetails'),false);
  tree.find(n=>n.type==='Pressable').props.onPress();
  tree=nodes(h.render('ExpandableSection',props));
  assert.equal(tree.some(n=>n.type==='PrivateDetails'),true);
  assert.equal(tree.find(n=>n.type==='Pressable').props.accessibilityState.expanded,true);
});

test('attendance and timeline labels use the selected day IST timezone',()=>{
  const h=harness();
  const result=h.render('formatActivityTime','2026-12-02T20:00:00Z');
  assert.match(result,/1:30/);
});

test('no captured points means missing summary evidence, not proof of zero movement',()=>{
  const h=harness(); h.state.kpiState='ready'; h.state.kpis={acceptedPoints:0,activity:[],distanceMetres:0,movingSeconds:0,haltCount:0};
  const sheet=nodes(h.render()).find(n=>n.type==='Sheet');
  assert.equal(sheet.props.subtitle,'No captured route for this day');
  assert.deepEqual(nodes(sheet.props.actions).filter(n=>n.props.label).map(n=>n.props.value),['—','—','—']);
});

test('GPS gap list discloses its remaining count and allows all gaps to be reviewed',()=>{
  const h=harness(); const gaps=Array.from({length:16},(_,i)=>({from:new Date(now+i*900_000).toISOString(),to:new Date(now+i*900_000+600_000).toISOString(),minutes:10}));
  let tree=h.render('GapList',{gaps});
  assert.equal((text(tree).match(/min\s+between route points/g)||[]).length,5);
  nodes(tree).find(n=>n.props.accessibilityLabel==='Show more GPS gaps').props.onPress();
  tree=h.render('GapList',{gaps});
  assert.equal((text(tree).match(/min\s+between route points/g)||[]).length,15);
  nodes(tree).find(n=>n.props.accessibilityLabel==='Show more GPS gaps').props.onPress();
  tree=h.render('GapList',{gaps});
  assert.equal((text(tree).match(/min\s+between route points/g)||[]).length,16);
  assert.equal(nodes(tree).some(n=>n.props.accessibilityLabel==='Show more GPS gaps'),false);
});

test('Android Back closes the calendar, then details, then returns to the roster without hijacking other screens',()=>{
  const h=harness(); let tree=nodes(h.render());
  tree.find(n=>n.props.accessibilityLabel==='Choose route date').props.onPress();h.render();
  assert.equal(h.back(),true); tree=nodes(h.render());
  assert.equal(tree.some(n=>n.props.title==='Choose a date'),false);
  assert.equal(tree.find(n=>n.type==='Sheet').props.expanded,true);
  assert.equal(h.back(),true);tree=nodes(h.render());
  assert.equal(tree.find(n=>n.type==='Sheet').props.expanded,false);
  assert.equal(h.back(),true);h.render();
  assert.equal(h.state.showingDirectory,true);assert.equal(h.back(),false);
  h.state.showingDirectory=false;h.render();h.focus(false);h.render();
  assert.equal(h.back(),false);
});
