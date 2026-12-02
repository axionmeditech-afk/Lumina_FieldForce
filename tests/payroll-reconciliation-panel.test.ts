import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

function harness() {
  const slots:any[]=[],effects:(()=>void)[]=[]; let cursor=0,uuid=0;
  const calls:any[]=[],reads:string[]=[];
  let status=async()=>({ items:[],counts:{} });
  let decide=async(_id:string,_decision:any)=>({ status:'pending',requestId:'saved-review' });
  const hooks={
    useState:(initial:any)=>{ const index=cursor++; if (!(index in slots)) slots[index]=initial;
      return [slots[index],(value:any)=>{ slots[index]=typeof value === 'function' ? value(slots[index]) : value; }]; },
    useRef:(initial:any)=>{ const index=cursor++; return slots[index] ??= { current:initial }; },
    useEffect:(work:()=>void)=>{ const index=cursor++; if (!(index in slots)) effects.push(()=>{ slots[index]={ cleanup:work() }; }); },
  };
  const source=readFileSync('components/AttendanceDeliveryPanel.tsx','utf8');
  const index=source.indexOf('  return <View'); assert(index>0);
  const instrumented=source.slice(0,index)+'return { data,error,busy,success,selected,refresh,review,save,setAction,setReference,setReason,setConfirmed,setSearch };\n}';
  const adapters:Record<string,any>={ react:hooks,'react-native':{},'expo-crypto':{ randomUUID:()=>`fixture-review-${++uuid}` },
    '@/contexts/ThemeContext':{ useAppTheme:()=>({ colors:{} }) },
    '@/lib/attendance-api':{ getAttendanceDeliveryStatus:async(id:string)=>{ reads.push(id); return status(); },
      getAttendanceDeliveryHistory:async()=>({ items:[] }),
      reconcileAttendanceDeliveryRemote:async(id:string,decision:any)=>{ calls.push(decision); return decide(id,decision); } },
  };
  const module={ exports:{} as any };
  runInNewContext(transformSync(instrumented,{ loader:'tsx',format:'cjs' }).code,{ module,exports:module.exports,Error,JSON,Promise,
    require:(name:string)=>{ assert(name in adapters,name); return adapters[name]; } });
  return { render:()=>{ cursor=0; const result=module.exports.AttendanceDeliveryPanel(); while(effects.length) effects.shift()!(); return result; },
    status:(next:typeof status)=>{ status=next; },decide:(next:typeof decide)=>{ decide=next; },calls,reads,
    dispose:()=>{ for (const slot of slots) slot?.cleanup?.(); } };
}
const item={ attendanceId:'attendance-test',companyId:'office',userId:'51',status:'uncertain',attempts:3,reason:null };
async function fill(h:ReturnType<typeof harness>) {
  await h.render().review(item);
  const form=h.render(); form.setAction('retry_not_received'); form.setReference('support-case-1'); form.setReason('Support confirmed no payroll record');
}

test('payroll panel requires explicit confirmation and reuses the decision ID after an unknown response',async()=>{
  const h=harness(); h.render(); assert.equal(h.reads.length,0,'no mount polling'); await fill(h);
  await h.render().save(); assert.equal(h.calls.length,0);
  h.render().setConfirmed(true);
  let reject!:(error:Error)=>void;
  h.decide(()=>new Promise((_resolve,no)=>{ reject=no; }));
  const first=h.render().save(); await h.render().save(); assert.equal(h.calls.length,1,'double tap is coalesced');
  reject(Error('Response lost')); await first; assert.equal(h.render().error,'Response lost');
  h.decide(async()=>({ status:'pending',requestId:'saved-review' }));
  h.status(async()=>{ throw Error('refresh failed'); });
  await h.render().save();
  assert.equal(h.calls.length,2); assert.equal(h.calls[0].requestId,h.calls[1].requestId); assert.equal(h.calls[0].expectedAttempts,3);
  assert.match(h.render().success,/Retry approval saved/); assert.match(h.render().error,/Decision saved/); assert.equal(h.render().selected,null);
});

test('payroll panel searches only on refresh and ignores late results after scope unmount',async()=>{
  const h=harness(); h.render().setSearch('specific-id'); h.render(); assert.equal(h.reads.length,0);
  let resolve!:(value:any)=>void; h.status(()=>new Promise(yes=>{ resolve=yes; }));
  const pending=h.render().refresh(); assert.deepEqual(h.reads,['specific-id']); h.dispose();
  resolve({ items:[item],counts:{ uncertain:1 } }); await pending; assert.equal(h.render().data,null);
});
