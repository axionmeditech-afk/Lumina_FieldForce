import type {PoolConnection} from 'mysql2/promise';
import {recoverAccountIdentity} from './identity-recovery';

export class AccessReviewScopeError extends Error {readonly status=403;readonly code='WORKSPACE_FORBIDDEN';}
export type AccessReviewScope={role:string;companyIds:string[];companies:{id:string;name:string}[]};
const clean=(value:unknown)=>String(value||'').trim().toLowerCase();
export async function readAccessReviewScope(conn:PoolConnection,actorId:string,locked=false):Promise<AccessReviewScope> {
  const id=(await recoverAccountIdentity(conn,actorId)).canonicalId,suffix=locked?' LOCK IN SHARE MODE':'';
  if(!/^\d+$/.test(id))throw new AccessReviewScopeError('Provision the current reviewer account before reviewing requests.');
  const [actors]=await conn.query<any[]>('SELECT admin,job,statut FROM nmy5_user WHERE rowid=?'+suffix,[id]);
  const actor=actors[0],role=Number(actor?.admin)===1?'admin':clean(actor?.job)==='human resources'?'hr':clean(actor?.job);
  if(!actor||Number(actor.statut)!==1||!['admin','hr','manager'].includes(role))throw new AccessReviewScopeError('Current review access is required.');
  if(role==='admin')return {role,companyIds:[],companies:[]};
  const [rows]=await conn.query<any[]>('SELECT company_ids_json FROM lff_user_workspace_access WHERE user_id=?'+suffix,[id]);
  let parsed:any;try{parsed=JSON.parse(rows[0]?.company_ids_json||'[]');}catch{parsed=[];}
  const companyIds=Array.isArray(parsed)?parsed.filter((id:unknown):id is string=>typeof id==='string'&&Boolean(id.trim())):[];
  const [companies]=await conn.query<any[]>('SELECT id,name FROM lff_companies'+suffix);
  return {role,companyIds,companies};
}
/** Unassigned or ambiguous registration names are an administrator's review queue. */
export function canReviewAccessRequest(scope:AccessReviewScope,request:any):boolean {
  if(scope.role==='admin')return true;
  const assigned=request.assignedCompanyIds;
  if(Array.isArray(assigned)&&assigned.length)return assigned.every(id=>typeof id==='string'&&scope.companyIds.includes(id)&&scope.companies.some(c=>c.id===id));
  if(request.status==='approved')return false;
  const name=clean(request.requestedCompanyName);
  if(!name)return false;
  const matches=scope.companies.filter(company=>clean(company.name)===name);
  return matches.length===1&&scope.companyIds.includes(matches[0].id);
}
