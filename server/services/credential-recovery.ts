import type {Pool,PoolConnection} from 'mysql2/promise';

import {accountGeneration,ensureAccountCredentialTables,writeAccountCredential} from './account-credentials';

import {AuthFlowError,authorizeAuthReviewer} from './auth-registration';

import {recoverAccountIdentity} from './identity-recovery';

import {assertAccountEnabled} from './account-controls';



export type CredentialDecision={requestId:string;userId:string;generation:string;expectedVersion:string|null;password:string;reason:string;confirmed:true};

export function parseCredentialDecision(userId:string,value:any):CredentialDecision {

  const password=typeof value?.password==='string'?value.password:'';

  if(!/^\d{1,20}$/.test(userId)||!/^[\w-]{16,64}$/.test(value?.requestId||'')||!/^[a-f0-9]{64}$/.test(value?.generation||'')

    ||!(value.expectedVersion===null||/^[\w-]{16,64}$/.test(value.expectedVersion||''))||value.confirmed!==true

    ||password.length<12||password.length>256||[/[a-z]/,/[A-Z]/,/\d/,/[^A-Za-z0-9\s]/].filter(pattern=>pattern.test(password)).length<3

    ||typeof value.reason!=='string'||value.reason.trim().length<5||value.reason.length>1000) {

    throw new AuthFlowError(400,'CREDENTIAL_INPUT','Confirm the verified account, provide a reason, and use a password of 12–256 characters with three character types.');

  }

  return {requestId:value.requestId,userId,generation:value.generation,expectedVersion:value.expectedVersion,password,reason:value.reason.trim(),confirmed:true};

}

export async function previewCredentialRecovery(pool:Pool,userId:string) {

  if(!/^\d{1,20}$/.test(userId))throw new AuthFlowError(400,'ACCOUNT_REQUIRED','Select a current account ID.');

  await ensureAccountCredentialTables(pool);

  const [rows]=await pool.query<any[]>(`SELECT u.rowid,u.login,u.email,u.datec,u.statut,c.version

    FROM nmy5_user u LEFT JOIN lff_account_credentials c ON c.user_id=CAST(u.rowid AS CHAR) WHERE u.rowid=?`,[userId]);

  const row=rows[0];

  if(!row||Number(row.statut)!==1)throw new AuthFlowError(409,'ACCOUNT_CHANGED','Select an active account and reload its details.');

  return {userId,login:row.login,email:row.email,generation:accountGeneration(row),version:row.version||null};

}

/** Caller holds the canonical attendance lock; password, revocation and audit share this transaction. */

export async function commitCredentialRecovery(conn:PoolConnection,actorId:string,input:CredentialDecision,

  hash:(password:string)=>string,digest:(input:string)=>string,superusers:string[]=[]) {

  const requestDigest=digest(JSON.stringify(input));

  await conn.beginTransaction();

  try {

    const actor=await recoverAccountIdentity(conn,actorId);

    if(actor.canonicalId===input.userId)throw new AuthFlowError(400,'SELF_RECOVERY','Use another administrator to recover this account.');

    const identity=await recoverAccountIdentity(conn,input.userId);

    if(identity.canonicalId!==input.userId)throw new AuthFlowError(409,'ACCOUNT_CHANGED','Select the current account.');

    const [rows]=await conn.query<any[]>('SELECT rowid,email,login,datec,statut,admin,job FROM nmy5_user WHERE rowid=? FOR UPDATE',[input.userId]);

    const row=rows[0];

    if(!row||Number(row.statut)!==1||accountGeneration(row)!==input.generation)throw new AuthFlowError(409,'ACCOUNT_CHANGED','Account details changed. Reload before recovering it.');

    await authorizeAuthReviewer(conn,actor.canonicalId,[],Number(row.admin)===1||String(row.job).toLowerCase()==='admin',superusers);

    await assertAccountEnabled(conn,identity.aliases);

    const [prior]=await conn.query<any[]>('SELECT * FROM lff_credential_audit WHERE request_id=?',[input.requestId]);

    if(prior[0]) {

      if(prior[0].actor_id!==actorId||prior[0].user_id!==input.userId||prior[0].request_digest!==requestDigest)throw new AuthFlowError(409,'DECISION_CONFLICT','This recovery ID was already used with different details.');

      const [current]=await conn.query<any[]>('SELECT version FROM lff_account_credentials WHERE user_id=?',[input.userId]);
      await conn.commit();return {userId:input.userId,replayed:true,superseded:current[0]?.version!==prior[0].credential_version};

    }

    const [owned]=await conn.query<any[]>('SELECT version FROM lff_account_credentials WHERE user_id=? FOR UPDATE',[input.userId]);

    if((owned[0]?.version||null)!==input.expectedVersion)throw new AuthFlowError(409,'CREDENTIAL_CHANGED','Credentials changed. Reload before recovering the account.');

    const version=await writeAccountCredential(conn,row,hash(input.password),'admin_recovery');

    const marks=identity.aliases.map(()=>'?').join(',');

    await conn.execute(`UPDATE lff_auth_sessions SET is_active=0,last_logout_at=NOW(),updated_at=NOW() WHERE user_id IN (${marks})`,identity.aliases);

    try {await conn.execute(`UPDATE lff_push_devices SET active=0,updated_at=NOW(3) WHERE user_id IN (${marks})`,identity.aliases);}

    catch(error){if((error as {code?:string}).code!=='ER_NO_SUCH_TABLE')throw error;}

    await conn.execute(`INSERT INTO lff_credential_audit(request_id,user_id,actor_id,action,reason,request_digest,credential_version)

      VALUES (?,?,?,'admin_recovery',?,?,?)`,[input.requestId,input.userId,actorId,input.reason,requestDigest,version]);

    await conn.commit();return {userId:input.userId,replayed:false};

  }catch(error){await conn.rollback();throw error;}

}

