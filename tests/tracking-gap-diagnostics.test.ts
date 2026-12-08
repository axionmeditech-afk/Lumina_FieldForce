import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnoseTrackingGaps, describeGapEvidence, isTrackingGapDiagnostics } from '../lib/field-tracking/gap-diagnostics';
import type { KpiPoint } from '../lib/field-tracking/history-metrics';
import { loadDailyHistory, type DailyPage } from '../lib/field-tracking/admin/history-loader';

const start=Date.parse('2026-12-03T03:00:00Z');
const point=(minute:number,reason:string|null=null,sessionId='a'):KpiPoint=>({sessionId,sequence:minute,latitude:23,longitude:72,accuracy:reason==='weak_accuracy'?120:10,speed:0,capturedAt:start+minute*60000,routeEligible:!reason,rejectionReason:reason});
const attendance=(from:number,to:number)=>[{type:'checkin',capturedAt:new Date(start+from*60000).toISOString()},{type:'checkout',capturedAt:new Date(start+to*60000).toISOString()}];

test('overnight attendance evidence clips to the selected day without a synthetic midnight checkout',()=>{
  const events=attendance(-180,360),before=JSON.stringify(events);
  const gaps=diagnoseTrackingGaps([],300000,events,{start,end:start+86400000});
  assert.equal(gaps[0].from,new Date(start).toISOString());assert.equal(gaps[0].minutes,360);
  assert.equal(JSON.stringify(events),before);
  assert.equal(diagnoseTrackingGaps([],300000,attendance(-180,-60),{start,end:start+86400000}).length,0);
});

test('invalid anchors cannot mask historical gaps and poor stationary fixes are classified as excluded',()=>{
  const gaps=diagnoseTrackingGaps([point(0),{...point(5),latitude:95},{...point(6,'stationary_noise'),accuracy:200},point(10)]);
  assert.equal(gaps.length,1);assert.equal(gaps[0].minutes,10);
  assert.equal(gaps[0].stationaryFixes,0);assert.equal(gaps[0].excludedFixes,2);
  assert.deepEqual(gaps[0].reasons,['Invalid coordinate','Poor accuracy']);
});

test('closed attendance pairs expose unverified route heads, tails and zero-point windows',()=>{
  const gaps=diagnoseTrackingGaps([point(15),point(20)],300000,attendance(0,40));
  assert.deepEqual(gaps.map(g=>[g.kind,g.minutes]),[['attendance_start',15],['attendance_end',20]]);
  const empty=diagnoseTrackingGaps([],300000,attendance(0,60));
  assert.equal(empty.length,1);assert.equal(empty[0].kind,'attendance_no_fixes');
  assert.match(describeGapEvidence(empty[0]),/policy|enabled/i);
});

test('attendance boundaries retain filtering evidence and stationary anchors without inventing work or checkout',()=>{
  const filtered=diagnoseTrackingGaps([point(5,'weak_accuracy')],300000,attendance(0,20));
  assert.equal(filtered[0].excludedFixes,1);assert.deepEqual(filtered[0].reasons,['Poor accuracy']);
  assert.equal(diagnoseTrackingGaps([point(5,'stationary_noise'),point(15,'stationary_noise')],300000,attendance(0,20)).length,0);
  assert.equal(diagnoseTrackingGaps([],300000,attendance(0,20).slice(0,1)).length,0,'no synthetic checkout for an open shift');
  assert.equal(diagnoseTrackingGaps([],300000,[attendance(0,20)[0],attendance(1,20)[0],attendance(0,20)[1]]).length,0,'ambiguous repeated check-in is not paired');
  assert.equal(diagnoseTrackingGaps([],300000,[{type:'checkin',capturedAt:'bad'},attendance(0,20)[1]]).length,0);
  const input=[point(20),point(0),point(40)];const before=JSON.stringify(input);
  assert.equal(diagnoseTrackingGaps(input,300000,[...attendance(0,20),...attendance(20,40)]).filter(g=>g.kind).length,0);
  assert.equal(JSON.stringify(input),before);
});
test('malformed or older diagnostic responses fall back safely to unknown evidence',()=>{
  for(const value of [undefined,{},[null],[{from:'bad',to:'bad',minutes:10}],[{from:new Date(start).toISOString(),to:new Date(start+600000).toISOString(),minutes:10,reasons:{}}]]) assert.equal(isTrackingGapDiagnostics(value),false);
  assert.equal(isTrackingGapDiagnostics(diagnoseTrackingGaps([point(0),point(10)])),true);
});
test('historical gaps explain only stored excluded and stationary evidence, without claiming the entire cause',()=>{
  const gaps=diagnoseTrackingGaps([point(0),point(2,'weak_accuracy'),point(4,'stationary_noise'),point(10)]);
  assert.equal(gaps.length,1);assert.equal(gaps[0].excludedFixes,1);assert.equal(gaps[0].stationaryFixes,1);
  assert.deepEqual(gaps[0].reasons,['Poor accuracy']);assert.match(describeGapEvidence(gaps[0]),/not the entire interval/);
  assert.match(describeGapEvidence(diagnoseTrackingGaps([point(0),point(10)])[0]),/Cause unknown/);
});
test('late offline ordering and interleaved sessions cannot contaminate gap evidence',()=>{
  const input=[point(10),point(0,null,'b'),point(2,'mock_location','b'),point(4,'stationary_noise'),point(0),point(5,null,'b')];
  const before=input.map(p=>p.capturedAt);const gaps=diagnoseTrackingGaps(input);
  assert.equal(gaps.length,1);assert.equal(gaps[0].sessionId,'a');assert.equal(gaps[0].excludedFixes,0);assert.equal(gaps[0].stationaryFixes,1);
  assert.deepEqual(input.map(p=>p.capturedAt),before);
});
test('exact threshold, invalid timestamps and boundary fixes do not invent historical gaps or causes',()=>{
  assert.equal(diagnoseTrackingGaps([point(0),point(5)]).length,0);
  assert.equal(diagnoseTrackingGaps([{...point(0),capturedAt:NaN},point(10)]).length,0);
  const gap=diagnoseTrackingGaps([point(0),{...point(10,'weak_accuracy'),sequence:9},point(10)])[0];
  assert.equal(gap.excludedFixes,0);
  const unknown=diagnoseTrackingGaps([point(0),point(5,'untrusted detailed reason'),point(10)])[0];
  assert.deepEqual(unknown.reasons,['Other filtering']);
});
const url='/daily?date=2026-12-03&tzOffsetMinutes=330';
function page(rawPoints:KpiPoint[],cursor:string|null):DailyPage {return {
  date:'2026-12-03',rawPoints,attendance:[],kpis:{nextVisit:null} as any,
  pagination:{nextCursor:cursor,snapshot:'fixture',total:4,pageSize:2,revision:'r1'},
  coverage:{complete:!cursor,pointLimit:2,returnedRawPoints:rawPoints.length,reason:cursor?'point_limit':null},
};}
test('complete paged history computes diagnostics across page boundaries and incremental recovery replaces gaps',async()=>{
  let call=0;
  const initial=await loadDailyHistory(url,'test',async<T>()=>(++call===1?page([point(0),point(2,'weak_accuracy')],'two'):page([point(4,'stationary_noise'),point(10)],null)) as T,()=>true);
  assert.equal(initial.kpis.gapDiagnostics?.[0].excludedFixes,1);assert.equal(initial.kpis.gapDiagnostics?.[0].stationaryFixes,1);
  const unchanged={...page([],null),pagination:{nextCursor:null,snapshot:'same',total:0,sourceTotal:4,pageSize:2,revision:'r1',delta:true}};
  const retained=await loadDailyHistory(url,'test',async<T>()=>unchanged as T,()=>true,initial);
  assert.equal(retained.kpis.gapDiagnostics,initial.kpis.gapDiagnostics,'an empty delta reuses diagnostic evidence without rescanning');
  const delta={...page([point(5)],null),pagination:{nextCursor:null,snapshot:'next',total:1,sourceTotal:5,pageSize:2,revision:'r2',delta:true}};
  const recovered=await loadDailyHistory(url,'test',async<T>()=>delta as T,()=>true,initial);
  assert.equal(recovered.kpis.gapDiagnostics?.length,0);
});

test('an attendance-only incremental update recomputes boundaries while reusing the route geometry',async()=>{
  let call=0;
  const initial=await loadDailyHistory(url,'test',async<T>()=>({...(++call===1?page([point(0),point(2,'weak_accuracy')],'two'):page([point(4,'stationary_noise'),point(10)],null)),attendance:attendance(0,10)}) as T,()=>true);
  const update={...page([],null),attendance:attendance(0,30),pagination:{nextCursor:null,snapshot:'next',total:0,sourceTotal:4,pageSize:2,revision:'r2',delta:true}};
  const result=await loadDailyHistory(url,'test',async<T>()=>update as T,()=>true,initial);
  assert.equal(result.points,initial.points);
  assert.equal(result.kpis.gapDiagnostics?.filter(g=>g.kind==='attendance_end')[0]?.minutes,20);
});

test('overnight context-only delta invalidates diagnostics while retaining geometry and daily attendance',async()=>{
  const checkin={type:'checkin',capturedAt:'2026-12-02T15:30:00.000Z'};
  const checkout={type:'checkout',capturedAt:'2026-12-03T00:30:00.000Z'};
  const first={...page([],null),attendanceContext:{complete:true,events:[checkin]},
    pagination:{nextCursor:null,snapshot:'initial',total:0,pageSize:2,revision:'r1'}};
  const initial=await loadDailyHistory(url,'test',async<T>()=>first as T,()=>true);
  assert.equal(initial.kpis.gapDiagnostics?.length,0);
  const delta={...first,attendanceContext:{complete:true,events:[checkin,checkout]},
    pagination:{nextCursor:null,snapshot:'next',total:0,sourceTotal:0,pageSize:2,revision:'r2',delta:true}};
  const result=await loadDailyHistory(url,'test',async<T>()=>delta as T,()=>true,initial);
  assert.equal(result.points,initial.points);assert.deepEqual(result.attendance,[]);
  assert.equal(result.kpis.gapDiagnostics?.[0].minutes,360);
  assert.equal(result.kpis.gapDiagnostics?.[0].from,'2026-12-02T18:30:00.000Z');
  assert.equal(result.kpis.gapDiagnosticsIncludeOvernight,true);
});
