import express from 'express';
import {once} from 'node:events';
import {registerFieldTrackingRoutes} from '../server/routes/field-tracking.routes';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import type {Pool} from 'mysql2/promise';
import {withVisitAssignment} from '../server/services/visit-assignment';
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};
export async function runVisitAssignmentChecks(db:Pool,check:(name:string,work:()=>Promise<void>)=>Promise<void>){
 const company='credential-office',date='2099-01-01',id='15101';
 await db.query("INSERT INTO nmy5_user(rowid,email,login,statut,admin,job,datec) VALUES (15101,'assignment@example.test','assignment-worker',1,0,'employee',NOW())");
 await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES ('assignment-old','assignment@example.test','approved')");
 const access=async(value:string)=>{await db.query('INSERT INTO lff_user_workspace_access(user_id,company_ids_json) VALUES (?,?) ON DUPLICATE KEY UPDATE company_ids_json=VALUES(company_ids_json)',[id,value]);};
 await access(JSON.stringify([company]));
 const create=(target=id,workspace=company,fail=false)=>withVisitAssignment(db,target,workspace,date,async(conn,identity,order)=>{
   await conn.query(`INSERT INTO lff_place_assignments(id,company_id,employee_id,assigned_by,place_id,place_name,latitude,longitude,queue_order,scheduled_date,scheduled_time,status) VALUES (?,?,?,'fixture','fixture','Fixture',23,72,?,?,'09:00:00','pending')`,[randomUUID(),workspace,identity.canonicalId,order,date]);
   if(fail)throw Error('fixture insert failure');return order;
 });
 const count=async()=>{const [rows]=await db.query<any[]>('SELECT COUNT(*) AS n FROM lff_place_assignments WHERE employee_id=?',[id]);return Number(rows[0].n);};
 await check('assignment rejects missing/empty/malformed/foreign target workspace and removed workspace without insertion',async()=>{
  for(const value of ['[]','invalid','["other"]']){await access(value);await assert.rejects(create());}
  await db.query('DELETE FROM lff_user_workspace_access WHERE user_id=?',[id]);await assert.rejects(create());
  await access(JSON.stringify([company]));await assert.rejects(create(id,'missing-office'));assert.equal(await count(),0);
 });
 await check('assignment HTTP rejects foreign target scope without creating a visit or inbox notification',async()=>{
  await access('[]');const app=express();app.use(express.json());let notified=false;
  registerFieldTrackingRoutes(app,{requireAuth:(req:any,_res:any,next:any)=>{req.auth={sub:'fixture-admin',role:'admin'};next();},getMySqlPool:async()=>db,isMySqlStateEnabled:()=>true,resolveRequestCompanyId:async()=>company,getRequestUser:()=>({companyIds:[company]}),findActiveAttendance:async()=>null,insertNotificationInMySql:async()=>{notified=true;}});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert(address&&typeof address!=='string');
  try{
   const response=await fetch(`http://127.0.0.1:${address.port}/api/field-tracking/assignments`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({companyId:company,employeeId:id,scheduledDate:date,scheduledTime:'09:00',place:{placeId:'fixture',name:'Fixture',address:'Fixture',latitude:23,longitude:72}})});
   assert.equal(response.status,403,await response.text());assert.equal(await count(),0);assert.equal(notified,false);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await access(JSON.stringify([company]));}
 });
 await check('assignment concurrent canonical and historical alias requests receive distinct ordered positions',async()=>{
  const orders=await Promise.all(Array.from({length:8},(_,i)=>create(i%2?id:'assignment-old')));
  assert.deepEqual(orders.sort((a,b)=>a-b),[1,2,3,4,5,6,7,8]);assert.equal(await count(),8);
  await db.query("UPDATE lff_place_assignments SET status='cancelled' WHERE employee_id=?",[id]);assert.equal(await create(),9);
 });
 await check('assignment transaction rolls back insertion on failure and releases lock for retry',async()=>{
  const before=await count();await assert.rejects(create(id,company,true),/fixture insert failure/);assert.equal(await count(),before);assert.equal(await create(),10);
 });
 await check('assignment waiting behind access revocation reads committed empty scope and cannot insert',async()=>{
  const conn=await db.getConnection();const name='attendance:'+createHash('sha256').update(id).digest('hex').slice(0,48);
  try{await conn.query('SELECT GET_LOCK(?,5)',[name]);await conn.beginTransaction();
   await conn.query('UPDATE lff_user_workspace_access SET company_ids_json=? WHERE user_id=?',['[]',id]);
   const before=await count();const pending=assert.rejects(create());await conn.commit();await conn.query('SELECT RELEASE_LOCK(?)',[name]);await pending;assert.equal(await count(),before);
  }finally{conn.release();}await access(JSON.stringify([company]));
 });
 await check('assignment holding access row lock commits before reassignment and subsequent assignment is rejected',async()=>{
  const entered=deferred(),release=deferred();
  const first=withVisitAssignment(db,id,company,date,async()=>{entered.resolve();await release.promise;return true;});
  await entered.promise;const revoke=access('[]');release.resolve();assert.equal(await first,true);await revoke;await assert.rejects(create());await access(JSON.stringify([company]));
 });
 await check('assignment rejects deactivated native user and explicit account tombstone',async()=>{
  await db.query('UPDATE nmy5_user SET statut=0 WHERE rowid=?',[id]);await assert.rejects(create());await db.query('UPDATE nmy5_user SET statut=1 WHERE rowid=?',[id]);
  await db.query("INSERT INTO lff_account_controls(user_id,canonical_id,deactivated_at,actor_id) VALUES (?,?,NOW(3),'fixture')",[id,id]);await assert.rejects(create());
 });
}
