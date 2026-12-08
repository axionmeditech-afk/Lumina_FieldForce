import {readAccessReviewScope,canReviewAccessRequest,AccessReviewScopeError} from './access-review-scope';
import {createHash} from 'node:crypto';
import type {Pool,PoolConnection} from 'mysql2/promise';
import {provisioningConnection,withProvisioningLock} from './provisioning-lock';
import {writeAccountCredential,accountGeneration,ensureAccountCredentialTables} from './account-credentials';
import {recoverAccountIdentity,IdentityRecoveryError} from './identity-recovery';

export class AuthFlowError extends Error {constructor(public status:number,public code:string,message:string){super(message);}}
type Deps={
  pool:()=>Promise<Pool>;prepare:()=>Promise<void>;
  upsert:(record:any,company?:string,options?:{systemAdministrator?:boolean})=>Promise<void>;
  writeRequest:(request:any)=>Promise<void>;readRequest:(id:string)=>Promise<any>;
  listRequests?:(status:any)=>Promise<any[]>;
  verifyPassword?:(hash:string,password:string)=>boolean;
  buildUser:(input:any)=>any;grant:(user:any)=>Promise<void>;
  authorize:(conn:PoolConnection,actorId:string,companies:string[],superuser:boolean)=>Promise<void>;
};
const ready=new WeakMap<Pool,Promise<void>>();
export async function ensureAuthFlowTables(pool:Pool):Promise<void> {
  if(!ready.has(pool)) ready.set(pool,(async()=>{
    await ensureAccountCredentialTables(pool);
    await pool.execute(`CREATE TABLE IF NOT EXISTS lff_auth_request_accounts (
      request_id VARCHAR(64) PRIMARY KEY,user_id VARCHAR(64) NOT NULL,account_generation CHAR(64) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),KEY idx_request_account(user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.execute(`CREATE TABLE IF NOT EXISTS lff_auth_flow_audit (
      operation_key VARCHAR(191) PRIMARY KEY,actor_id VARCHAR(64) NOT NULL,user_id VARCHAR(64) NULL,
      payload_hash CHAR(64) NOT NULL,action VARCHAR(32) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  })().catch(error=>{ready.delete(pool);throw error;}));await ready.get(pool);
}
async function account(conn:PoolConnection,id:string){
  const [rows]=await conn.query<any[]>('SELECT rowid,email,login,datec,statut,admin FROM nmy5_user WHERE rowid=? FOR UPDATE',[id]);return rows[0];
}
export function createAuthRegistration(deps:Deps) {
  const transaction=async<T>(email:string,work:(conn:PoolConnection)=>Promise<T>,bootstrap=false):Promise<T>=>{
    const pool=await deps.pool();await deps.prepare();await ensureAuthFlowTables(pool);
    const run=()=>withProvisioningLock(pool,email,async()=>{
      const conn=provisioningConnection.getStore()!;
      try{await conn.beginTransaction();const result=await work(conn);await conn.commit();return result;}
      catch(error){await conn.rollback();throw error;}
    });
    return bootstrap?withProvisioningLock(pool,'__initial_administrator__',run):run();
  };
  return {
    async list(actorId:string,status:any) {
      const pool=await deps.pool();await deps.prepare();
      const conn=await pool.getConnection();
      try {
        await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await conn.beginTransaction();
        const scope=await readAccessReviewScope(conn,actorId);
        if(!deps.listRequests)throw Error('Request storage is unavailable.');
        const requests=await provisioningConnection.run(conn,()=>deps.listRequests!(status));
        const visible=requests.filter(request=>canReviewAccessRequest(scope,request));
        await conn.commit();return visible;
      }catch(error){await conn.rollback();throw error;}finally{conn.release();}
    },
    async create(record:any,company:string,input:{kind:'pending'|'bootstrap'|'admin';request?:any;actorId?:string;systemAdministrator?:boolean;password?:string}) {
      const original=record.user.id;
      try{return await transaction(record.user.email,async conn=>{
        if(input.kind==='bootstrap') {
          const [admins]=await conn.query<any[]>("SELECT rowid FROM nmy5_user WHERE statut=1 AND (admin=1 OR LOWER(TRIM(job))='admin') LIMIT 1 FOR UPDATE");
          if(admins.length)throw new AuthFlowError(409,'BOOTSTRAP_CLOSED','Initial administrator setup is already complete. Sign in normally.');
        }
        if(input.kind==='admin')await deps.authorize(conn,input.actorId||'',[],Boolean(input.systemAdministrator));
        const email=record.user.email.trim().toLowerCase();
        if(input.kind==='pending') {
          const [requests]=await conn.query<any[]>("SELECT id FROM lff_access_requests WHERE email=? AND status='pending' ORDER BY requested_at DESC LIMIT 1 FOR UPDATE",[email]);
          if(requests.length)return {alreadyPending:true,request:await deps.readRequest(String(requests[0].id))};
        }
        const [existing]=await conn.query<any[]>('SELECT rowid FROM nmy5_user WHERE LOWER(TRIM(email))=? LIMIT 2 FOR UPDATE',[email]);
        let retainedCredential:any=null;
        if(existing.length) {
          if(existing.length!==1||input.kind!=='pending')throw new AuthFlowError(409,'ACCOUNT_EXISTS','An account already exists. Use its pending request or Account & Access.');
          const previous=await account(conn,String(existing[0].rowid));
          const [requests]=await conn.query<any[]>("SELECT id,status FROM lff_access_requests WHERE email=? ORDER BY requested_at DESC,id DESC LIMIT 1 FOR UPDATE",[email]);
          const [owned]=await conn.query<any[]>('SELECT password_hash,version,account_generation FROM lff_account_credentials WHERE user_id=? FOR UPDATE',[String(previous.rowid)]);
          retainedCredential=owned[0];
          if(Number(previous.statut)!==0||requests[0]?.status!=='rejected'||!retainedCredential
            ||retainedCredential.account_generation!==accountGeneration(previous)||!input.password||!deps.verifyPassword?.(retainedCredential.password_hash,input.password)) {
            throw new AuthFlowError(409,'ACCOUNT_EXISTS','Use the existing password to resubmit a rejected request, or ask an administrator to review the account.');
          }
          record.user.id=String(previous.rowid);record.passwordHash=retainedCredential.password_hash;
          if(input.request)input.request.passwordHash=retainedCredential.password_hash;
        }
        if(input.request)await deps.writeRequest(input.request);
        await deps.upsert(record,company,{systemAdministrator:input.kind==='bootstrap'?true:input.systemAdministrator});
        await conn.execute('UPDATE nmy5_user SET job=? WHERE rowid=?',[record.user.role,record.user.id]);
        const owner=await account(conn,record.user.id);
        if(!owner)throw new IdentityRecoveryError('Created account could not be verified.');
        const credentialVersion=retainedCredential?.version || await writeAccountCredential(conn,owner,record.passwordHash,input.kind);
        if(input.kind!=='pending') {
          const [saved]=await conn.query<any[]>('SELECT company_ids_json FROM lff_user_workspace_access WHERE user_id=? FOR UPDATE',[record.user.id]);
          let ids:string[]=[],selected:any;
          if(saved[0]) {
            // Policy migration may already have recovered an administrator's decision.
            // Preserve that row, including explicit empty access and its audit metadata.
            let parsed:unknown;
            try {parsed=JSON.parse(saved[0].company_ids_json);}
            catch {throw new AuthFlowError(409,'WORKSPACE_INVALID','Saved workspace access needs administrator review.');}
            if(!Array.isArray(parsed)||parsed.some(id=>typeof id!=='string'||!id.trim()))throw new AuthFlowError(409,'WORKSPACE_INVALID','Saved workspace access needs administrator review.');
            if(parsed.length) {
              const [workspaces]=await conn.query<any[]>(`SELECT id,name FROM lff_companies WHERE id IN (${parsed.map(()=>'?').join(',')}) LOCK IN SHARE MODE`,parsed);
              ids=[...new Set<string>(parsed)].filter(id=>workspaces.some(row=>row.id===id));
              selected=workspaces.find(row=>row.id===ids[0]);
            }
          } else {
            const [workspaces]=await conn.query<any[]>('SELECT id,name FROM lff_companies WHERE LOWER(TRIM(name))=? LOCK IN SHARE MODE',[company.trim().toLowerCase()]);
            if(workspaces.length>1)throw new AuthFlowError(409,'WORKSPACE_AMBIGUOUS','Workspace name is ambiguous. Use a unique existing workspace.');
            selected=workspaces[0];ids=selected?[String(selected.id)]:[];
            await conn.execute('INSERT INTO lff_user_workspace_access(user_id,company_ids_json,updated_by) VALUES (?,?,?)',[record.user.id,JSON.stringify(ids),input.actorId||record.user.id]);
          }
          if(ids.length)await syncApprovedGeofences(conn,record.user.id,ids);
          // A company name in a registration form does not create a workspace.
          record.user.companyIds=ids;record.user.companyId=ids[0]||'';record.user.companyName=selected?.name||'';
        }
        if(input.request)await conn.execute('INSERT INTO lff_auth_request_accounts(request_id,user_id,account_generation) VALUES (?,?,?)',[input.request.id,record.user.id,accountGeneration(owner)]);
        if(input.kind==='bootstrap'||input.systemAdministrator)await deps.grant(record.user);
        await conn.execute(`INSERT INTO lff_auth_flow_audit(operation_key,actor_id,user_id,payload_hash,action) VALUES (?,?,?,?,?)`,
          [input.request?`request:${input.request.id}:create`:`create:${record.user.id}`,input.actorId||record.user.id,record.user.id,createHash('sha256').update(JSON.stringify({email,kind:input.kind})).digest('hex'),input.kind]);
        return {alreadyPending:false,user:record.user,request:input.request,credentialVersion};
      },input.kind==='bootstrap');}catch(error){record.user.id=original;throw error;}
    },
    async review(actorId:string,requestId:string,input:any) {
      await deps.prepare();
      const initial=await deps.readRequest(requestId);
      if(!initial)throw new AuthFlowError(404,'REQUEST_MISSING','Access request not found.');
      if(!['approved','rejected'].includes(input.action)||!['employee','salesperson','manager','hr','admin'].includes(input.role||initial.requestedRole))throw new AuthFlowError(400,'REVIEW_INVALID','Select a valid decision and role.');
      const decision={action:input.action,role:input.role||initial.requestedRole,companyIds:input.action==='approved'?input.companyIds||[]:[],
        managerId:input.managerId||null,managerName:input.managerName||null,stockistId:input.stockistId||null,stockistName:input.stockistName||null,comment:input.comment||''};
      if(decision.action!=='approved') {decision.managerId=null;decision.managerName=null;decision.stockistId=null;decision.stockistName=null;}
      else if(decision.role==='salesperson'){decision.managerId=null;decision.managerName=null;}
      else {decision.stockistId=null;decision.stockistName=null;}
      const digest=createHash('sha256').update(JSON.stringify(decision)).digest('hex');
      return transaction(initial.email,async conn=>{
        // Source workspace must be authorized too; a caller cannot move a foreign request into its own office.
        const scope=await readAccessReviewScope(conn,actorId,true);
        if(!canReviewAccessRequest(scope,initial))throw new AccessReviewScopeError('This request is outside your assigned workspaces.');
        const targetCompanies=decision.action==='approved'?decision.companyIds:scope.companyIds;
        await deps.authorize(conn,actorId,targetCompanies,decision.action==='approved'&&decision.role==='admin');
        const [locked]=await conn.query<any[]>('SELECT id,email,status FROM lff_access_requests WHERE id=? FOR UPDATE',[requestId]);
        if(!locked[0]||String(locked[0].email).toLowerCase()!==String(initial.email).toLowerCase())throw new AuthFlowError(409,'REQUEST_CHANGED','Request identity changed. Reload before reviewing.');
        const [prior]=await conn.query<any[]>('SELECT actor_id,payload_hash FROM lff_auth_flow_audit WHERE operation_key=?',['review:'+requestId]);
        if(prior[0]) {
          if(prior[0].actor_id!==actorId||prior[0].payload_hash!==digest)throw new AuthFlowError(409,'REQUEST_REVIEWED','Another decision already completed. Reload the request.');
          return {request:await deps.readRequest(requestId),replayed:true};
        }
        if(locked[0].status!=='pending')throw new AuthFlowError(409,'REQUEST_REVIEWED','This request is no longer pending. Reload it.');
        const current=await deps.readRequest(requestId);
        if(!canReviewAccessRequest(scope,current))throw new AccessReviewScopeError('Request workspace changed. Reload before reviewing.');
        const [bindings]=await conn.query<any[]>('SELECT user_id,account_generation FROM lff_auth_request_accounts WHERE request_id=?',[requestId]);
        let owner=bindings[0]?await account(conn,String(bindings[0].user_id)):null;
        if(bindings[0]&&(!owner||bindings[0].account_generation!==accountGeneration(owner)))throw new IdentityRecoveryError('Request account generation changed. Administrator review is required.');
        if(!bindings[0]) {
          const [candidates]=await conn.query<any[]>('SELECT rowid FROM nmy5_user WHERE LOWER(TRIM(email))=? LIMIT 2 FOR UPDATE',[String(current.email).toLowerCase()]);
          if(candidates.length>1)throw new IdentityRecoveryError('Request credential ownership is ambiguous.');
          if(candidates[0])owner=await account(conn,String(candidates[0].rowid));
        }
        if(owner&&(Number(owner.statut)!==0||String(owner.email).trim().toLowerCase()!==String(current.email).trim().toLowerCase()))throw new AuthFlowError(409,'ACCOUNT_CHANGED','The pending account changed. Use Account & Access for an active account.');
        const reviewed={...current,status:decision.action,approvedRole:decision.action==='approved'?decision.role:null,
          assignedCompanyIds:decision.companyIds,reviewedAt:new Date().toISOString(),reviewedById:actorId,reviewedByName:actorId,reviewComment:decision.comment,
          assignedManagerId:decision.managerId,assignedManagerName:decision.managerName,assignedStockistId:decision.stockistId,assignedStockistName:decision.stockistName,
          passwordHash:decision.action==='approved'?null:current.passwordHash};
        let user:any=null;
        if(decision.action==='approved') {
          if(!decision.companyIds.length)throw new AuthFlowError(400,'WORKSPACE_REQUIRED','Select a workspace.');
          const [companies]=await conn.query<any[]>(`SELECT id,name,primary_branch FROM lff_companies WHERE id IN (${decision.companyIds.map(()=>'?').join(',')}) LOCK IN SHARE MODE`,decision.companyIds);
          if(companies.length!==new Set(decision.companyIds).size)throw new AuthFlowError(400,'WORKSPACE_INVALID','Select an existing workspace.');
          const primary=companies.find(row=>row.id===decision.companyIds[0]);
          const [credentials]=owner?await conn.query<any[]>('SELECT password_hash,account_generation FROM lff_account_credentials WHERE user_id=?',[String(owner.rowid)]):[[]];
          if(credentials[0]&&credentials[0].account_generation!==accountGeneration(owner))throw new IdentityRecoveryError('Credential generation changed.');
          if(!bindings[0]&&credentials[0]&&credentials[0].password_hash!==current.passwordHash)throw new IdentityRecoveryError('Pending request does not own this credential.');
          const secureHash=credentials[0]?.password_hash||current.passwordHash;
          if(!secureHash)throw new AuthFlowError(409,'CREDENTIAL_MISSING','The request has no verified credential. Submit a new request.');
          user={...deps.buildUser({name:current.name,email:current.email,companyName:primary.name,role:decision.role,department:current.requestedDepartment,branch:current.requestedBranch}),
            id:owner?String(owner.rowid):'access_'+requestId,role:decision.role,approvalStatus:'approved',companyId:primary.id,companyIds:decision.companyIds,companyName:primary.name};
          await deps.writeRequest(reviewed);
          await deps.upsert({user,passwordHash:secureHash,approvalStatus:'approved'},primary.name);
          owner=await account(conn,user.id);
          await conn.execute('UPDATE nmy5_user SET job=? WHERE rowid=?',[decision.role,user.id]);
          if(!credentials[0])await writeAccountCredential(conn,owner,secureHash,'approved_request');
          await conn.execute(`INSERT INTO lff_user_workspace_access(user_id,company_ids_json,updated_by) VALUES (?,?,?)
            ON DUPLICATE KEY UPDATE company_ids_json=VALUES(company_ids_json),updated_by=VALUES(updated_by),updated_at=NOW(3)`,[user.id,JSON.stringify(decision.companyIds),actorId]);
          await syncApprovedGeofences(conn,user.id,decision.companyIds);
          if(decision.role==='admin')await deps.grant(user);
        } else {await deps.writeRequest(reviewed);}
        if(owner) {
          await conn.execute(`INSERT INTO lff_auth_request_accounts(request_id,user_id,account_generation) VALUES (?,?,?)
            ON DUPLICATE KEY UPDATE user_id=VALUES(user_id),account_generation=VALUES(account_generation)`,[requestId,String(owner.rowid),accountGeneration(owner)]);
        }
        await conn.execute('INSERT INTO lff_auth_flow_audit(operation_key,actor_id,user_id,payload_hash,action) VALUES (?,?,?,?,?)',['review:'+requestId,actorId,owner?String(owner.rowid):null,digest,decision.action]);
        return {request:reviewed,user,replayed:false};
      });
    },
  };
}

export async function authorizeAuthReviewer(conn:PoolConnection,actorId:string,companies:string[],superuser:boolean,superuserEmails:string[]=[]):Promise<void> {
  const id=(await recoverAccountIdentity(conn,actorId)).canonicalId;
  if(!/^\d+$/.test(id))throw new AuthFlowError(403,'REVIEWER_UNPROVISIONED','Provision the current reviewer account before reviewing requests.');
  const [rows]=await conn.query<any[]>('SELECT rowid,admin,statut,job,email,login FROM nmy5_user WHERE rowid=? LOCK IN SHARE MODE',[id]);
  const actor=rows[0],job=String(actor?.job||'').trim().toLowerCase(),role=Number(actor?.admin)===1?'admin':job==='human resources'?'hr':job;
  if(!actor||Number(actor.statut)!==1||!['admin','hr','manager'].includes(role))throw new AuthFlowError(403,'REVIEW_FORBIDDEN','Current review access is required.');
  if(superuser&&!(Number(actor.admin)===1&&(String(actor.rowid)==='1'||actor.login==='admin'||superuserEmails.includes(String(actor.email).toLowerCase()))))throw new AuthFlowError(403,'SUPERUSER_REQUIRED','A system administrator must approve this role.');
  if(role!=='admin') {
    const [access]=await conn.query<any[]>('SELECT company_ids_json FROM lff_user_workspace_access WHERE user_id=? LOCK IN SHARE MODE',[id]);
    const saved=JSON.parse(access[0]?.company_ids_json||'[]');
    if(!companies.length||companies.some(id=>!saved.includes(id)))throw new AuthFlowError(403,'WORKSPACE_FORBIDDEN','Review only requests assigned to your workspaces.');
  }
}

/** Approval and office/geofence membership commit together; no catch-and-ignore sync. */
async function syncApprovedGeofences(conn:PoolConnection,id:string,companyIds:string[]) {
  const aliases=[id,`dolibarr_${id}`];
  const [zones]=await conn.query<any[]>(`SELECT id,company_id,assigned_employee_ids_json FROM lff_geofences
    WHERE company_id IN (${companyIds.map(()=>'?').join(',')})
    OR JSON_CONTAINS(assigned_employee_ids_json,JSON_QUOTE(?))
    OR JSON_CONTAINS(assigned_employee_ids_json,JSON_QUOTE(?)) ORDER BY id FOR UPDATE`,[...companyIds,...aliases]);
  for(const zone of zones) {
    const current=typeof zone.assigned_employee_ids_json==='string'?JSON.parse(zone.assigned_employee_ids_json):zone.assigned_employee_ids_json;
    if(current!==null && !Array.isArray(current))throw new AuthFlowError(409,'GEOFENCE_INVALID','Workspace geofence membership needs review.');
    const next=(current||[]).filter((value:string)=>!aliases.includes(value));
    if(companyIds.includes(zone.company_id))next.push(id);
    await conn.execute('UPDATE lff_geofences SET assigned_employee_ids_json=?,updated_at=NOW() WHERE id=?',[JSON.stringify([...new Set(next)]),zone.id]);
  }
}
