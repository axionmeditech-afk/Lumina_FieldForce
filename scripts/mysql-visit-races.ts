import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import type {Pool} from 'mysql2/promise';
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};
export async function runVisitRaceChecks(db:Pool,a:any,b:any,check:(name:string,work:()=>Promise<void>)=>Promise<void>){
 const app=express();app.use(express.json());let holdRead:(()=>Promise<void>)|null=null, lockRequested:(()=>void)|null=null;
 let afterArrivalRead:(()=>Promise<void>)|null=null;
 const routePool=new Proxy(db,{get(target,key){
  if(key==='execute')return async(sql:string,...args:any[])=>{const result=await (target.execute as any)(sql,...args);if(sql.includes("SELECT * FROM lff_place_assignments WHERE id=?")&&sql.includes("status='pending'"))await afterArrivalRead?.();return result;};
  const value=(target as any)[key];return typeof value==='function'?value.bind(target):value;
 }});
 b.registerFieldTrackingRoutes(app,{
  requireAuth:(req:any,_res:any,next:any)=>{req.auth={sub:'9001',role:'employee',deviceId:'fixture'};next();},
  getMySqlPool:async()=>routePool,isMySqlStateEnabled:()=>true,resolveRequestCompanyId:async()=>'office',
  getRequestUser:()=>({companyId:'office',companyIds:['office']}),
  findActiveAttendance:async(id:string)=>{await holdRead?.();return b.findActiveAttendanceInMySql(id);},
  withAttendanceLock:(id:string,work:any)=>{lockRequested?.();return b.withAttendanceLock(id,work);},
 });
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert(address&&typeof address!=='string');
 const base=`http://127.0.0.1:${address.port}/api/field-tracking`;
 const post=(id:string,action:string,extra:any={})=>fetch(`${base}/assignments/${id}/${action}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({activeAttendanceId:'visit-race-in',samples:[{latitude:23,longitude:72,accuracy:5,capturedAt:new Date(Date.now()-2500).toISOString(),mocked:false},{latitude:23,longitude:72,accuracy:5,capturedAt:new Date().toISOString(),mocked:false}],...extra})});
 const seed=async()=>{
  await db.query("DELETE FROM lff_attendance WHERE id IN ('visit-race-in','visit-race-out')");
  await db.query("INSERT INTO lff_attendance(id,user_id,user_name,type,timestamp,company_id) VALUES ('visit-race-in','concurrent-old','Fixture','checkin',DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 HOUR),'office')");
  await db.query("DELETE FROM lff_place_assignments WHERE id IN ('visit-race-a','visit-race-b')");
  for(const id of ['visit-race-a','visit-race-b'])await db.query("INSERT INTO lff_place_assignments(id,company_id,employee_id,assigned_by,place_id,place_name,latitude,longitude,queue_order,scheduled_date,scheduled_time,status) VALUES (?,'office','concurrent-old','fixture','fixture','Fixture',23,72,1,'2020-01-01','09:00:00','pending')",[id]);
 };
 const closeShift=()=>db.query("INSERT INTO lff_attendance(id,user_id,user_name,type,timestamp,company_id,action_source) VALUES ('visit-race-out','9001','Fixture','checkout',UTC_TIMESTAMP(3),'office','manual')");
 try{
  // Triggers the real additive table initialization using only this owned database.
  const initialized=await fetch(base+'/assignments');assert.equal(initialized.status,200,await initialized.text());
  await check('checkout wins the canonical lock before a visit starts; late visit cannot mutate a closed shift',async()=>{
   await seed();const entered=deferred(),release=deferred(),requested=deferred();lockRequested=requested.resolve;
   const checkout=a.withAttendanceLock('concurrent-old',async()=>{entered.resolve();await release.promise;await closeShift();});
   await entered.promise;const visit=post('visit-race-a','start');await requested.promise;release.resolve();await checkout;
   const result=await visit;assert.equal(result.status,403,await result.text());
   const [rows]=await db.query<any[]>("SELECT status FROM lff_place_assignments WHERE id='visit-race-a'");assert.equal(rows[0].status,'pending');lockRequested=null;
  });
  await check('a visit holding the canonical attendance lock commits before queued checkout; concurrent starts produce one active visit',async()=>{
   await seed();const entered=deferred(),release=deferred();holdRead=async()=>{entered.resolve();await release.promise;};
   const visit=post('visit-race-a','start');await entered.promise;let closed=false;
   const checkout=a.withAttendanceLock('9001',async()=>{const [rows]=await db.query<any[]>("SELECT status FROM lff_place_assignments WHERE id='visit-race-a'");assert.equal(rows[0].status,'in_progress');await closeShift();closed=true;});
   assert.equal(closed,false);release.resolve();const result=await visit;assert.equal(result.status,200,await result.text());await checkout;holdRead=null;
   await seed();const responses=await Promise.all([post('visit-race-a','start'),post('visit-race-b','start')]);
   assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
   const [rows]=await db.query<any[]>("SELECT id FROM lff_place_assignments WHERE id IN ('visit-race-a','visit-race-b') AND status='in_progress'");assert.equal(rows.length,1);
  });
  await check('concurrent supervisor cancellation wins before arrival update without a false successful arrival',async()=>{
   await seed();const entered=deferred(),release=deferred();afterArrivalRead=async()=>{entered.resolve();await release.promise;};
   const arriving=post('visit-race-a','arrive');await entered.promise;
   await db.query("UPDATE lff_place_assignments SET status='cancelled' WHERE id='visit-race-a'");release.resolve();
   const result=await arriving;assert.equal(result.status,409,await result.text());afterArrivalRead=null;
   const [rows]=await db.query<any[]>("SELECT status,arrived_at FROM lff_place_assignments WHERE id='visit-race-a'");assert.equal(rows[0].status,'cancelled');assert.equal(rows[0].arrived_at,null);
  });
  await check('visit arrival/start/completion reject stale attendance and missing or different workspace; approved aliases retain access',async()=>{
   await seed();
   for(const action of ['arrive','start','complete']){const result=await post('visit-race-a',action,{activeAttendanceId:'old'});assert.equal(result.status,409,await result.text());}
   await db.query("UPDATE lff_attendance SET company_id=NULL WHERE id='visit-race-in'");assert.equal((await post('visit-race-a','arrive')).status,409);
   await db.query("UPDATE lff_attendance SET company_id='second' WHERE id='visit-race-in'");assert.equal((await post('visit-race-a','arrive')).status,403);
   await db.query("UPDATE lff_attendance SET company_id='office' WHERE id='visit-race-in'");
   const arrived=await post('visit-race-a','arrive');assert.equal(arrived.status,200,await arrived.text());
   await db.query("UPDATE lff_place_assignments SET status='cancelled' WHERE id='visit-race-a'");assert.equal((await post('visit-race-a','start')).status,404);
  });
 }finally{
  server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
  await db.query("DELETE FROM lff_attendance WHERE id IN ('visit-race-in','visit-race-out')");
  await db.query("DELETE FROM lff_place_assignments WHERE id IN ('visit-race-a','visit-race-b')");
 }
}
