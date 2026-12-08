import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import type { Pool } from 'mysql2/promise';
import { registerTrackingDiagnosticRoutes } from '../server/routes/tracking-diagnostics.routes';
import { ensureDiagnosticTable, readDiagnosticPage, storeDiagnosticSamples, inspectStoredGap } from '../server/services/tracking-diagnostics';
import { diagnosticFixture, diagnosticSqlite, loadDiagnosticModule } from '../tests/helpers/diagnostics-fixture';
import { loadDiagnosticHistory } from '../lib/field-tracking/admin/diagnostic-loader';
import { explainHistoricalGap } from '../lib/field-tracking/diagnostic-history';
import { FieldRequestError } from '../lib/field-tracking/request-error';

export async function runDiagnosticMySqlChecks(db: Pool, check: (name: string, work: () => Promise<void>) => Promise<void>) {
  const now = Date.now(), observedAt = new Date(now).toISOString();
  const date = new Date(now+330*60000).toISOString().slice(0,10);
  const sample = (id: string, extra: Parameters<typeof diagnosticFixture>[0] = {}) => diagnosticFixture({ id, observedAt, ...extra });
  const scope = { companyId: 'office', aliases: ['51','old-app','access_req'], start: new Date(now-86400000), end: new Date(now+86400000), after: 0 };
  const app = express(); app.use(express.json({ limit: '100kb' }));
  registerTrackingDiagnosticRoutes(app, {
    getMySqlPool: async () => db,
    requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: req.header('x-actor') || '51', role: req.header('x-role') || 'admin' }; next(); },
    requireStore: (_req: any, _res: any, next: any) => next(),
    resolveWorkspace: async (_req, company) => company === 'office' ? company : null,
  });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/field-tracking/diagnostics/`;
  const post = (samples: unknown[], actor='51') => fetch(base+'batch', { method: 'POST', headers: { 'content-type':'application/json','x-actor':actor }, body: JSON.stringify({ samples }) });
  const query = new URLSearchParams({ companyId:'office',employeeId:'51',date,tzOffsetMinutes:'330' }).toString();
  try {
    await check('independent gap probe distinguishes stored usable fixes from absent/foreign data without returning a route', async () => {
      const interval = { companyId:'office', aliases:['51','old-app'], from:new Date('2026-12-01T00:00:00Z'), to:new Date('2026-12-02T00:00:00Z'),sessionId:'session' };
      const result = await inspectStoredGap(db,interval); assert.ok(result.usablePoints>0); assert.equal(result.complete,true);
      await db.execute("INSERT INTO lff_tracking_points(point_id,session_id,company_id,employee_id,sequence_no,latitude,longitude,accuracy,captured_at,route_eligible,mocked) VALUES ('diagnostic-mock','session','office','old-app',9999,23,72,8,'2026-12-01 05:00:00',1,1)");
      assert.equal((await inspectStoredGap(db,interval)).usablePoints,result.usablePoints,'A legacy inconsistent mock flag must not count as usable evidence');
      assert.doesNotMatch(JSON.stringify(result),/latitude|longitude|employee|session/);
      assert.equal((await inspectStoredGap(db,{...interval,aliases:['52']})).usablePoints,0);
      assert.equal((await inspectStoredGap(db,{...interval,sessionId:'another'})).usablePoints,0);
      const gapQuery=new URLSearchParams({companyId:'office',employeeId:'51',from:interval.from.toISOString(),to:interval.to.toISOString(),sessionId:'session'}).toString();
      assert.equal((await fetch(base+'gap?'+gapQuery)).status,200);
      assert.equal((await fetch(base+'gap?'+gapQuery,{headers:{'x-role':'employee'}})).status,403);
      assert.equal((await fetch(base+'gap?'+gapQuery.replace('office','foreign'))).status,403);
    });
    await check('diagnostics actual SQLite retry -> HTTP verified historical owner -> MySQL -> admin gap evidence', async () => {
      const h = await diagnosticSqlite();
      try {
        await h.outbox.insertDiagnosticSample(sample('roundtrip'));
        let loseResponse = true;
        const sync = loadDiagnosticModule('lib/field-tracking/tracking/diagnostic-sync.ts', {
          '@/lib/storage': { getCurrentUser: async () => ({ id:'51' }) }, '../request-error': { FieldRequestError }, './diagnostic-database': h.outbox,
          '../api': { getMyTrackingIdentity: async () => ({ aliases:['51','old-app'] }), uploadDiagnosticSamples: async (samples: unknown[]) => {
            const response = await post(samples); assert.equal(response.status,200);
            if (loseResponse) { loseResponse = false; throw Error('lost successful response'); }
            return response.json();
          } },
        });
        await sync.syncFieldDiagnosticOutbox(true); assert.equal((await h.outbox.getPendingDiagnosticSamples(['old-app'])).length,1);
        await sync.syncFieldDiagnosticOutbox(true); assert.equal((await h.outbox.getPendingDiagnosticSamples(['old-app'])).length,0);
        const [rows] = await db.query<any[]>("SELECT COUNT(*) n FROM lff_tracking_diagnostics WHERE sample_id='roundtrip'"); assert.equal(rows[0].n,1);
        const history = await loadDiagnosticHistory({ companyId:'office',employeeId:'51',date }, async query => {
          const response = await fetch(base+'history?'+query); assert.equal(response.status,200); return response.json();
        }, () => true);
        assert.equal(history.samples[0].employeeId,'old-app'); assert.equal(history.complete,true);
        assert.match(explainHistoricalGap({sessionId:'session',from:new Date(now-600000).toISOString(),to:new Date(now+60000).toISOString(),minutes:11},history).join(' '),/C: Saved/);
      } finally { h.sqlite.close(); }
    });
    await check('diagnostic endpoints reject other owners, foreign sessions, invalid payloads and unauthorized reads', async () => {
      assert.equal((await post([sample('other',{employeeId:'52'})])).status,403);
      assert.equal((await post([sample('other',{companyId:'other'})])).status,403);
      assert.equal((await post([sample('new-foreign',{sessionId:'unknown',companyId:'other'})])).status,403);
      assert.equal((await post([{...sample('private'),latitude:23}])).status,400);
      assert.equal((await post([sample('future',{observedAt:new Date(now+3600000).toISOString()})])).status,400);
      assert.equal((await post([sample('dup'),sample('dup')])).status,400);
      assert.equal((await fetch(base+'history?'+query,{headers:{'x-role':'employee'}})).status,403);
      assert.equal((await fetch(base+'history?'+query.replace('office','other'))).status,403);
      assert.equal((await fetch(base+'history?'+query+'&after=1')).status,400);
      assert.equal((await post([sample('approved-request',{employeeId:'access_req'})])).status,200);
    });
    await check('diagnostic duplicate payload conflicts roll back the complete batch and leave route rows unchanged', async () => {
      const [before] = await db.query<any[]>('SELECT COUNT(*) n FROM lff_tracking_points');
      assert.equal((await post([sample('must-rollback'),sample('roundtrip',{pendingPoints:100})])).status,409);
      const [rows] = await db.query<any[]>("SELECT COUNT(*) n FROM lff_tracking_diagnostics WHERE sample_id='must-rollback'"); assert.equal(rows[0].n,0);
      const [after] = await db.query<any[]>('SELECT COUNT(*) n FROM lff_tracking_points'); assert.equal(after[0].n,before[0].n);
    });
    await check('diagnostic MySQL pages preserve immutable snapshot, scope and indexes across more than 200 observations', async () => {
      const batch = Array.from({length:205},(_,i)=>sample('page-'+i,{companyId:'paging'}));
      await storeDiagnosticSamples(db,batch);
      const first = await readDiagnosticPage(db,{...scope,companyId:'paging'});
      assert.equal(first.samples.length,200); assert.equal(first.total,205); assert.ok(first.nextCursor);
      await storeDiagnosticSamples(db,[sample('new-after-snapshot',{companyId:'paging'})]);
      const second = await readDiagnosticPage(db,{...scope,companyId:'paging',after:first.nextCursor!,snapshot:first.snapshot,total:first.total});
      assert.equal(second.samples.length,5); assert.equal(second.nextCursor,null);
      assert.equal((await readDiagnosticPage(db,{...scope,aliases:['52']})).samples.length,0);
      const [plan] = await db.query<any[]>('EXPLAIN SELECT row_id FROM lff_tracking_diagnostics WHERE company_id=? AND employee_id=? AND observed_at>=? AND observed_at<?',['paging','old-app',scope.start,scope.end]);
      assert.match(String(plan[0].possible_keys),/idx_diagnostic_scope/);
    });
    await check('diagnostic late commit below cursor is detected; retention does not acknowledge route data', async () => {
      await ensureDiagnosticTable(db);
      const writer = await db.getConnection();
      try {
        await writer.beginTransaction(); const pending = sample('late-diagnostic',{companyId:'late'});
        await writer.execute('INSERT INTO lff_tracking_diagnostics(sample_id,session_id,employee_id,company_id,observed_at,payload,received_at) VALUES (?,?,?,?,?,?,?)',
          [pending.id,pending.sessionId,pending.employeeId,pending.companyId,new Date(observedAt),JSON.stringify(pending),new Date(observedAt)]);
        // Avoid retention cleanup contention with an open transaction by using a direct independent fixture insert.
        const newer = sample('newer-diagnostic',{companyId:'late'});
        await db.execute('INSERT INTO lff_tracking_diagnostics(sample_id,session_id,employee_id,company_id,observed_at,payload,received_at) VALUES (?,?,?,?,?,?,?)',
          [newer.id,newer.sessionId,newer.employeeId,newer.companyId,new Date(observedAt),JSON.stringify(newer),new Date(observedAt)]);
        const before = await readDiagnosticPage(db,{...scope,companyId:'late'}); assert.equal(before.total,1);
        await writer.commit();
        await assert.rejects(readDiagnosticPage(db,{...scope,companyId:'late',after:before.snapshot,snapshot:before.snapshot,total:before.total}),/history_changed/);
      } finally { await writer.rollback(); writer.release(); }
      await storeDiagnosticSamples(db,[sample('expired',{observedAt:new Date(now-31*86400000).toISOString()})]);
      const [expired] = await db.query<any[]>("SELECT COUNT(*) n FROM lff_tracking_diagnostics WHERE sample_id='expired'"); assert.equal(expired[0].n,0);
      const old = sample('old-retained',{observedAt:new Date(now-40*86400000).toISOString()});
      await db.execute('INSERT INTO lff_tracking_diagnostics(sample_id,session_id,employee_id,company_id,observed_at,payload,received_at) VALUES (?,?,?,?,?,?,?)',
        [old.id,old.sessionId,old.employeeId,old.companyId,new Date(old.observedAt),JSON.stringify(old),new Date(observedAt)]);
      assert.equal((await readDiagnosticPage(db,{...scope,start:new Date(now-41*86400000),end:new Date(now-39*86400000)})).total,0,'read retention holds before physical cleanup runs');
    });
  } finally { server.close(); server.closeAllConnections(); }
}
