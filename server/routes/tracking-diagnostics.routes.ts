import type { Express, Request } from 'express';
import type { Pool } from 'mysql2/promise';
import { diagnosticBatchSchema } from '@/lib/field-tracking/diagnostic-history';
import { localDateBounds, normalizeTimezoneOffset } from '@/lib/field-tracking/history-metrics';
import { recoverAccountIdentity } from '../services/identity-recovery';
import { readDiagnosticPage, storeDiagnosticSamples, inspectStoredGap } from '../services/tracking-diagnostics';

type Deps = { requireAuth: any; requireStore: any; getMySqlPool:()=>Promise<Pool>;
  resolveWorkspace:(req:Request,companyId:string)=>Promise<string|null> };
export function registerTrackingDiagnosticRoutes(app: Express, deps: Deps) {
  const budgets = new Map<string,{at:number;count:number}>();
  app.get('/api/field-tracking/diagnostics/gap',deps.requireAuth,deps.requireStore,async(req,res)=>{
    if(!['admin','hr','manager'].includes(req.auth?.role||'')){res.status(403).json({message:'Supervisor access is required.'});return;}
    const company=String(req.query.companyId||''),employee=String(req.query.employeeId||''),sessionId=String(req.query.sessionId||'');
    const from=new Date(String(req.query.from||'')),to=new Date(String(req.query.to||''));
    if(!employee||employee.length>128||!company||company.length>128||sessionId.length>128
      ||!Number.isFinite(+from)||!Number.isFinite(+to)||+to<=+from||+to-+from>86400000){res.status(400).json({message:'Invalid diagnostic interval.'});return;}
    try{
      if(!await deps.resolveWorkspace(req,company)){res.status(403).json({message:'Workspace access is required.'});return;}
      const pool=await deps.getMySqlPool(),identity=await recoverAccountIdentity(pool,employee);
      res.set('Cache-Control','no-store').json(await inspectStoredGap(pool,{companyId:company,aliases:identity.aliases,from,to,sessionId}));
    }catch{res.status(503).json({message:'Stored point inspection unavailable. Route history is unchanged.'});}
  });
  app.post('/api/field-tracking/diagnostics/batch',deps.requireAuth,deps.requireStore,async(req,res)=>{
    const parsed=diagnosticBatchSchema.safeParse(req.body), actor=String(req.auth?.sub||'');
    if(!actor){res.status(401).json({message:'Sign in to upload diagnostics.'});return;}
    if(!parsed.success || new Set(parsed.data.samples.map(sample=>sample.id)).size!==parsed.data.samples.length
      || parsed.data.samples.some(sample=>Date.parse(sample.observedAt)>Date.now()+300000)){
      res.status(400).json({message:'Invalid diagnostic samples.'});return;
    }
    const now=Date.now(),previous=budgets.get(actor);
    const budget=previous&&now-previous.at>=0&&now-previous.at<60000?previous:{at:now,count:0};
    if(budget.count>=30){res.status(429).json({message:'Diagnostics will retry shortly.'});return;}
    budget.count++;if(budgets.size>=10000&&!budgets.has(actor))budgets.delete(budgets.keys().next().value!);budgets.set(actor,budget);
    try{
      const pool=await deps.getMySqlPool(),identity=await recoverAccountIdentity(pool,actor);
      const scopeCache=new Map<string,boolean>();
      for(const sample of parsed.data.samples){
        if(!identity.aliases.includes(sample.employeeId)){res.status(403).json({message:'Diagnostic owner does not match this account.'});return;}
        const [rows]=await pool.execute<any[]>('SELECT employee_id,company_id FROM lff_tracking_sessions WHERE id=? LIMIT 1',[sample.sessionId]);
        if(rows[0]&&(!identity.aliases.includes(String(rows[0].employee_id))||String(rows[0].company_id)!==sample.companyId)){
          res.status(403).json({message:'Diagnostic session ownership mismatch.'});return;
        }
        if(!scopeCache.has(sample.companyId))scopeCache.set(sample.companyId,Boolean(await deps.resolveWorkspace(req,sample.companyId)));
        if(!scopeCache.get(sample.companyId)&&!rows[0]){res.status(403).json({message:'Workspace access or an established historical session is required.'});return;}
      }
      const acknowledged=await storeDiagnosticSamples(pool,parsed.data.samples);
      res.set('Cache-Control','no-store').json({acknowledged,receivedAt:new Date().toISOString()});
    }catch(error){res.status(error instanceof Error&&error.message==='diagnostic_id_conflict'?409:503).json({message:'Diagnostic history could not be saved. Route points are unaffected.'});}
  });
  app.get('/api/field-tracking/diagnostics/history',deps.requireAuth,deps.requireStore,async(req,res)=>{
    if(!['admin','hr','manager'].includes(req.auth?.role||'')){res.status(403).json({message:'Supervisor access is required.'});return;}
    const company=String(req.query.companyId||''),employee=String(req.query.employeeId||''),date=String(req.query.date||'');
    let bounds:ReturnType<typeof localDateBounds>;
    const after=Number(req.query.after??0),snapshot=req.query.snapshot==null?undefined:Number(req.query.snapshot),total=req.query.total==null?undefined:Number(req.query.total);
    try{bounds=localDateBounds(date,normalizeTimezoneOffset(req.query.tzOffsetMinutes));
      if(new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||!Number.isSafeInteger(after)||after<0
        ||snapshot!=null&&(!Number.isSafeInteger(snapshot)||snapshot<after)
        ||total!=null&&(!Number.isSafeInteger(total)||total<0)
        ||after>0&&(snapshot==null||total==null))throw Error('invalid');
    }catch{res.status(400).json({message:'Invalid diagnostic date or cursor.'});return;}
    try{
      if(!employee||!company||!await deps.resolveWorkspace(req,company)){res.status(403).json({message:'Workspace access is required.'});return;}
      const pool=await deps.getMySqlPool(),identity=await recoverAccountIdentity(pool,employee);
      res.set('Cache-Control','no-store').json(await readDiagnosticPage(pool,{companyId:company,aliases:identity.aliases,...bounds,after,snapshot,total}));
    }catch(error){res.status(error instanceof Error&&error.message==='diagnostic_history_changed'?409:503).json({message:'Historical diagnostics changed or are unavailable. Refresh to retry. Route history is unchanged.'});}
  });
}
