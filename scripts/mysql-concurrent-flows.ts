import { runVisitRaceChecks } from './mysql-visit-races';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { runInNewContext } from 'node:vm';
import { build, transformSync } from 'esbuild';
import ts from 'typescript';
import express from 'express';
import type { Pool } from 'mysql2/promise';
import { ensureAttendanceAuditColumns } from '../server/services/attendance-schema';
import { getUserWorkspaceAccess, saveUserWorkspaceAccess } from '../server/services/user-workspace-access';
import { ensureAttendanceShiftTables, normalizeWorkspaceShift, queueShiftAutoCloseEvent, shiftWindow } from '../server/services/attendance-shifts';
import { ensureAttendanceReconciliationTable, reconcileAttendanceDelivery, type ReconciliationDecision } from '../server/services/attendance-reconciliation';
import { ensureAttendanceDeliveryTable, enqueueAttendanceDelivery, drainAttendanceDelivery, commitAttendanceReview } from '../server/services/attendance-delivery';
import { persistAttendanceTransition } from '../server/services/attendance-transition';
import { withCurrentWorkspaceSchedule } from '../server/services/shift-cutoff';
import { IdentityRecoveryError } from '../server/services/identity-recovery';
import { previewIdentityResolution,commitIdentityResolution } from '../server/services/identity-resolution';

const requireModule = createRequire(import.meta.url);
async function runtime(pool: Pool) {
  // Each bundle has its own local queue but uses the same real MySQL named lock.
  const output = await build({ stdin: { contents: `
    export * from './server/services/attendance-lock';
    export * from './server/routes/field-tracking.routes';
    export * from './server/routes/users.routes';
    export * from './server/routes/attendance-actions.routes';
    export * from './server/routes/attendance.routes';
    export * from './server/services/shift-cutoff';
  `, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    plugins: [{ name: 'fixture-only', setup(b) {
      b.onResolve({ filter: /mysql-state$/ }, () => ({ path: 'fixture-mysql', external: true }));
    } }] });
  const module = { exports: {} as any };
  runInNewContext(output.outputFiles[0].text, { module, exports: module.exports, console, Date, Error, Promise, setTimeout, clearTimeout,
    require: (name: string) => name === 'fixture-mysql' ? { getMySqlPool: async () => pool, isMySqlStateEnabled: () => true } : requireModule(name),
  });
  const lock = module.exports;
  const source = readFileSync('server/routes.ts', 'utf8');
  const ast = ts.createSourceFile('routes.ts', source, ts.ScriptTarget.Latest, true);
  const names = ['ensureAttendanceTable', 'mapAttendanceRow', 'getAttendanceByIdFromMySql', 'insertAttendanceInMySql',
    'findActiveAttendanceInMySql', 'toIsoTimestamp', 'toSqlTimestamp', 'parseIsoDate', 'normalizeApprovalStatusValue'];
  const functions = names.map(name => {
    const node = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.ok(node, name); return node.getText(ast);
  }).join('\n');
  const helpers = { exports: {} as any };
  runInNewContext(transformSync(`let attendanceTableEnsured=false, attendanceLegacyStateHydrated=true;\n${functions}\nmodule.exports={${names.join(',')}};`, { loader: 'ts', format: 'cjs' }).code,
    { module: helpers, exports: helpers.exports, Date, console, ...lock, ensureAttendanceAuditColumns,
      isMySqlStateEnabled: () => true, getMySqlPool: async () => pool,
      // CREATE TABLE already contains these indexes; no legacy-data hydration.
      ensureMySqlIndex: async () => undefined,
    });
  return { ...lock, ...helpers.exports };
}

export async function runConcurrentMySqlChecks(db: Pool, check: (name: string, work: () => Promise<void>) => Promise<void>) {
  const a = await runtime(db), b = await runtime(db);
  await a.ensureAttendanceTable();
  await ensureAttendanceDeliveryTable(db);
  await ensureAttendanceReconciliationTable(db);
  await check('scheduler event schema initializes on actual MySQL 8 without unsupported ALTER syntax', async () => {
    // An older fixture schema forces the actual additive migration path.
    await db.query(`CREATE TABLE lff_attendance_shift_events (
      id VARCHAR(64) PRIMARY KEY, company_id VARCHAR(64) NOT NULL, user_id VARCHAR(64) NOT NULL,
      event_date DATE NOT NULL, event_kind VARCHAR(48) NOT NULL, details LONGTEXT,
      created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY uk_lff_shift_event_once(company_id,user_id,event_date,event_kind)
    ) ENGINE=InnoDB`);
    await db.query("INSERT INTO lff_attendance_shift_events(id,company_id,user_id,event_date,event_kind,details) VALUES ('legacy-reminder','office','9001','2026-12-02','checkout_reminder','{\"preserve\":true}')");
    await ensureAttendanceShiftTables(db);
    const [columns] = await db.query<any[]>("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='lff_attendance_shift_events'");
    for (const name of ['sent_at','last_attempt_at','attempt_count','cancelled_at','claim_token']) assert(columns.some(row => row.COLUMN_NAME === name));
    const [rows] = await db.query<any[]>("SELECT details,attempt_count,sent_at FROM lff_attendance_shift_events WHERE id='legacy-reminder'");
    assert.equal(rows[0].details,'{"preserve":true}'); assert.equal(rows[0].attempt_count,0); assert.equal(rows[0].sent_at,null);
  });
  await check('attendance audit migration supports MySQL 8 and concurrent re-entry without rewriting records', async () => {
    await db.query("INSERT INTO lff_attendance(id,user_id,user_name,type,timestamp,action_source,requires_review,close_reason) VALUES ('migration-proof','9001','Test','checkout',UTC_TIMESTAMP(),'workspace_change',1,'Retain audit')");
    await Promise.all([ensureAttendanceAuditColumns(db), ensureAttendanceAuditColumns(db)]);
    const [rows] = await db.query<any[]>("SELECT action_source,requires_review,close_reason FROM lff_attendance WHERE id='migration-proof'");
    assert.equal(rows[0].close_reason, 'Retain audit'); assert.equal(rows[0].requires_review, 1);
    await db.query("DELETE FROM lff_attendance WHERE id='migration-proof'");
  });
  await db.query("ALTER TABLE nmy5_user ADD job VARCHAR(191)");
  await db.query("INSERT INTO nmy5_user(rowid,email,login,statut) VALUES (9001,'concurrent@example.test','concurrent-test',1)");
  await db.query("ALTER TABLE lff_users ADD role VARCHAR(32), ADD company_id VARCHAR(64), ADD company_name VARCHAR(191), ADD company_ids_json LONGTEXT, ADD department VARCHAR(191), ADD branch VARCHAR(191), ADD updated_at DATETIME");
  await db.query("ALTER TABLE lff_access_requests ADD approved_role VARCHAR(32), ADD assigned_company_ids_json LONGTEXT, ADD reviewed_at DATETIME, ADD reviewed_by_id VARCHAR(64), ADD reviewed_by_name VARCHAR(191), ADD review_comment TEXT");
  await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES ('concurrent-old','concurrent@example.test','approved')");
  await check('overnight presence survives a reopened runtime and checkout closes only its workspace', async () => {
    const ids = ['night-presence', 'night-other-close', 'night-real-close'];
    try {
      await db.query("INSERT INTO lff_attendance(id,user_id,user_name,type,timestamp,company_id) VALUES ('night-presence','concurrent-old','Fixture','checkin','2026-12-03 16:30:00','office')");
      const reopened = await runtime(db);
      const active = await reopened.findActiveAttendanceInMySql('9001');
      assert.equal(active.id, 'night-presence');
      assert.equal(active.timestamp, '2026-12-03T16:30:00.000Z');
      await db.query("INSERT INTO lff_attendance(id,user_id,user_name,type,timestamp,company_id,action_source) VALUES ('night-other-close','9001','Fixture','checkout','2026-12-04 02:00:00','second','geofence_exit')");
      assert.equal((await b.findActiveAttendanceInMySql('9001')).id, 'night-presence');
      await db.query("INSERT INTO lff_attendance(id,user_id,user_name,type,timestamp,company_id,action_source) VALUES ('night-real-close','9001','Fixture','checkout','2026-12-04 03:00:00','office','geofence_exit')");
      assert.equal(await reopened.findActiveAttendanceInMySql('concurrent-old'), null);
      const [rows] = await db.query<any[]>("SELECT id,action_source,timestamp FROM lff_attendance WHERE id IN (?,?,?)", ids);
      assert.equal(rows.length, 3, 'reads do not synthesize midnight attendance');
      assert.equal(rows.find(row => row.id === 'night-real-close').action_source, 'geofence_exit');
    } finally { await db.query('DELETE FROM lff_attendance WHERE id IN (?,?,?)', ids); }
  });
  await runVisitRaceChecks(db,a,b,check);
  const companies = new Map(['office','second'].map(id => [id, { id, name: id, primaryBranch: 'Test' }]));
  const trim = (v: any) => String(v || '').trim();
  let hold: (() => Promise<void>) | null = null;
  let queued: (() => void) | null = null;
  let accessReviewer = { id:'admin',name:'Fixture Admin',email:'admin@example.test',role:'admin' };
  const auth = (req: any, _res: any, next: any) => { req.auth = { sub: req.path.startsWith('/api/users') ? 'admin' : '9001', role: req.path.startsWith('/api/users') ? 'admin' : 'manager', deviceId: 'test-device' }; next(); };
  const app = express(); app.use(express.json());
  a.registerUserRoutes(app, {
    getMySqlPool: async () => db, requireAuth: auth, requireRoles: () => (_req: any, _res: any, next: any) => next(),
    getRequestUser: () => accessReviewer,
    normalizeWhitespace: trim, normalizeEmail: (v: any) => trim(v).toLowerCase(), normalizeLoginKey: trim,
    normalizeCompanyIds: (ids: any) => [...new Set(ids)], normalizeRole: trim, isSalesRole: () => false,
    normalizeDepartmentForRole: () => 'Test', getCompanyProfilesByIds: async () => companies,
    isDolibarrSuperuserReviewer: async () => false, removeAuthUserByEmail: () => {}, randomUUID,
    prepareAttendance: a.ensureAttendanceTable,
    withAttendanceLock: (id: string, work: () => Promise<any>) => a.withAttendanceLock(id, async () => { await hold?.(); return work(); }),
  });
  b.registerAttendanceActionRoutes(app, {
    ...b, requireAuth: auth, parseCheckPayload: (req: any) => req.body, ensureUserMatch: () => true,
    withAttendanceLock: (id: string, work: () => Promise<any>) => { queued?.(); return b.withAttendanceLock(id, work); },
    isMySqlStateEnabled: () => true, prepareAttendance: b.ensureAttendanceTable,
    durableAttendanceDelivery: true,
    persistAttendanceTransition: async (records: any[]) => {
      const conn = b.attendanceConnection.getStore();
      return persistAttendanceTransition(records,conn,async record => { await b.insertAttendanceInMySql(record); await enqueueAttendanceDelivery(conn,record); });
    },
    getRequestUser: () => ({ name: 'Fixture Worker', companyIds: ['office'] }),
    // Deliberately stale auth cache, even after access has moved to second.
    resolveRequestCompanyId: async () => 'office',
    getLockedWorkspaceAccess: async () => getUserWorkspaceAccess(b.attendanceConnection.getStore(), '9001'),
    listGeofencesForUserResolved: async () => [{ id: 'test-zone', companyId: 'office', latitude: 23, longitude: 72, radius: 100 }],
    isAutoCheckoutEnabled: async () => true,
    resolveGeofenceStatus: () => ({ insideConfirmed: true, inside: true, activeZone: { id: 'test-zone', companyId: 'office' } }),
    MAX_LOCATION_ACCURACY_METERS: 120, MIN_LOCATION_SAMPLE_COUNT: 2, MAX_EVIDENCE_AGE_MS: 120000,
    isFreshDate: () => true, broadcastAttendanceUpdate: () => {},
    resolveDolibarrConfigForUser: async () => ({}), syncAttendanceWithDolibarr: async () => {},
  });
  const registerReview = (runtime: any, target: any) => runtime.registerAttendanceRoutes(target, {
    ...runtime, getMySqlPool: async () => db,
    requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: '9002', role: req.headers['x-test-role'] || 'hr' }; next(); },
    getRequestUser: () => ({ id: '9002', name: 'Fixture HR', companyIds: ['office'] }),
    normalizeCompanyIds: (ids: string[]) => ids,
    broadcastAttendanceUpdate: () => {},
  });
  registerReview(a, app);
  const secondReview = express.Router(); registerReview(b, secondReview); app.use('/second', secondReview);
  await db.query("INSERT INTO nmy5_user(rowid,email,login,statut) VALUES (9002,'reviewer@example.test','reviewer-test',1)");
  await saveUserWorkspaceAccess(db, '9002', ['office'], 'test-admin');
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  const access = () => fetch(url + '/api/users/9001/access', { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'manager', companyIds: ['second'], trackingEnabled: false, autoCheckoutEnabled: false }) });
  const attendance = (type: string, requestId: string, extra: Record<string, unknown> = {}) => fetch(url + '/api/attendance/' + type, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: '9001', userName: 'Test', deviceId: 'test-device', requestId, latitude: 23, longitude: 72,
      biometricVerified: true, locationAccuracyMeters: 10, locationSampleCount: 3, capturedAtClient: new Date().toISOString(), ...extra }) });
  const reset = async () => {
    await db.query('DELETE FROM lff_attendance_delivery_audit');
    await db.query('DELETE FROM lff_attendance_delivery');
    await db.query('DELETE FROM lff_attendance');
    await saveUserWorkspaceAccess(db, '9001', ['office'], 'test-admin');
    await a.insertAttendanceInMySql({ id: 'race-in', userId: 'concurrent-old', userName: 'Test', companyId: 'office', type: 'checkin', timestamp: new Date(Date.now()-3600000).toISOString(), deviceId: 'test-device', geofenceId: 'test-zone', source: 'mobile' });
  };
  const cutoff = (runtime: any, enabled = true, activeId = 'race-in') => runtime.closeAttendanceAtShiftCutoff({
    withLock: runtime.withAttendanceLock, enabled: async () => enabled,
    findActive: runtime.findActiveAttendanceInMySql, insert: runtime.insertAttendanceInMySql, broadcast: () => {},
  }, { userId: '9001', companyId: 'office', active: true }, '2026-12-02', new Date(Date.now()-60000), activeId);
  const review = (id: string, status: string, second = false, role = 'hr') => fetch(url + (second ? '/second' : '') + '/api/attendance/' + id + '/approval', {
    method: 'PATCH', headers: { 'content-type': 'application/json', 'x-test-role': role }, body: JSON.stringify({ status, comment: 'Fixture review' }),
  });
  try {
    await check('actual Save Access wins concurrent checkout and stale-cache check-in across independent server runtimes', async () => {
      await reset(); let release!: () => void, entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      hold = async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); };
      const saving = access(); await Promise.race([started, saving.then(result => { throw Error('Save ended before lock: HTTP ' + result.status); })]);
      let waiters = 0, bothQueued!: () => void;
      const waiting = new Promise<void>(resolve => { bothQueued = resolve; });
      queued = () => { if (++waiters === 2) bothQueued(); };
      const checkingOut = attendance('checkout','concurrent-out');
      const checkingIn = attendance('checkin','stale-in');
      await waiting;
      release();
      const [saved, out, checkin] = await Promise.all([saving, checkingOut, checkingIn]);
      assert.equal(saved.status, 200, await saved.text());
      assert.equal(out.status, 400, await out.text());
      assert.equal(checkin.status, 409, await checkin.text());
      const [rows] = await db.query<any[]>("SELECT * FROM lff_attendance WHERE type='checkout'");
      assert.equal(rows.length, 1); assert.equal(rows[0].action_source, 'workspace_change');
      assert.equal(rows[0].user_id, 'concurrent-old'); assert.equal(rows[0].requires_review, 1);
      assert.equal(rows[0].approval_status, 'pending');
      assert.deepEqual((await getUserWorkspaceAccess(db, '9001'))?.companyIds, ['second']);
      hold = null; queued = null;
    });
    await check('manual checkout followed by access save does not fabricate a second system checkout; retry is idempotent', async () => {
      await reset();
      const manual = await attendance('checkout','manual-first'); assert.equal(manual.status, 201, await manual.text());
      const saved = await access(); assert.equal(saved.status, 200, await saved.text());
      assert.equal((await attendance('checkout','manual-first')).status, 200);
      const [rows] = await db.query<any[]>("SELECT action_source,requires_review FROM lff_attendance WHERE type='checkout'");
      assert.equal(rows.length, 1); assert.equal(rows[0].action_source, 'user'); assert.equal(rows[0].requires_review, 0);
    });
    await check('simultaneous manual and geofence HTTP checkout creates one durable close and preserves its source', async () => {
      await reset();
      const [manual, automatic] = await Promise.all([
        attendance('checkout', 'manual-race'),
        attendance('checkout', 'geofence-race', { actionSource: 'geofence_exit', activeAttendanceId: 'race-in',
          latitude: 23.02, locationSampleWindowMs: 30000, biometricVerified: false }),
      ]);
      assert.deepEqual([manual.status, automatic.status].sort(), [201, 400]);
      const [rows] = await db.query<any[]>("SELECT action_source,requires_review FROM lff_attendance WHERE type='checkout'");
      assert.equal(rows.length, 1); assert.equal(rows[0].action_source, manual.status === 201 ? 'user' : 'geofence_exit');
      assert.equal(rows[0].requires_review, 0);
    });
    await check('two cutoff instances and a manual checkout share one durable close; stale active IDs and disabled policy cannot close', async () => {
      await reset();
      assert.equal(await cutoff(a, false), null); assert.equal(await cutoff(a, true, 'obsolete-checkin'), null);
      const [first, second, manual] = await Promise.all([cutoff(a), cutoff(b), attendance('checkout', 'cutoff-race')]);
      const [rows] = await db.query<any[]>("SELECT * FROM lff_attendance WHERE type='checkout'");
      assert.equal(rows.length, 1);
      if (first || second) {
        assert.equal(manual.status, 400); assert.equal(rows[0].action_source, 'shift_cutoff');
        assert.equal(rows[0].approval_status, 'pending'); assert.equal(rows[0].requires_review, 1);
        assert.equal(rows[0].user_id, 'concurrent-old');
      } else assert.equal(manual.status, 201);
      assert.equal(await cutoff(a), null);
    });
    await check('competing HR approvals/rejections across instances produce one review and stale imports cannot overwrite its audit', async () => {
      await reset(); const closed = await cutoff(a); assert(closed);
      const [approve, reject] = await Promise.all([review(closed.id,'approved'), review(closed.id,'rejected',true)]);
      assert.deepEqual([approve.status,reject.status].sort(), [200,409]);
      const saved = await a.getAttendanceByIdFromMySql(closed.id);
      assert.equal(saved.approvalStatus, approve.status === 200 ? 'approved' : 'rejected');
      const [queued] = await db.query<any[]>('SELECT * FROM lff_attendance_delivery');
      assert.equal(queued.length, approve.status === 200 ? 1 : 0);
      await b.insertAttendanceInMySql({ ...closed, userId: '9001', actionSource: 'user', approvalStatus: 'approved', requiresReview: false });
      const afterImport = await a.getAttendanceByIdFromMySql(closed.id);
      assert.equal(afterImport.approvalStatus, saved.approvalStatus); assert.equal(afterImport.approvalReviewedById, '9002');
      assert.equal(afterImport.actionSource, 'shift_cutoff'); assert.equal(afterImport.userId, 'concurrent-old');
      assert.equal(afterImport.timestamp, saved.timestamp);
      assert.equal((await review(closed.id,'approved')).status, 409);
    });
    await check('system-close review enforces HR role and saved reviewer workspace despite stale request cache', async () => {
      await reset(); const closed = await cutoff(a); assert(closed);
      assert.equal((await review(closed.id,'approved',false,'manager')).status,403);
      await saveUserWorkspaceAccess(db,'9002',['second'],'test-admin');
      assert.equal((await review(closed.id,'approved')).status,403);
      assert.equal((await a.getAttendanceByIdFromMySql(closed.id)).approvalStatus,'pending');
      await saveUserWorkspaceAccess(db,'9002',['office'],'test-admin');
      assert.equal((await review(closed.id,'rejected')).status,200);
      assert.equal((await a.getAttendanceByIdFromMySql(closed.id)).requiresReview,true);
    });
    await check('scheduler reads only transition fields instead of attendance photos and review metadata', async () => {
      await reset();
      await db.execute("UPDATE lff_attendance SET photo=? WHERE id='race-in'",['x'.repeat(1024*1024)]);
      const [before] = await db.query<any[]>("SELECT * FROM lff_attendance WHERE id='race-in'");
      const [after] = await db.query<any[]>("SELECT id,type,timestamp FROM lff_attendance WHERE id='race-in'");
      const beforeBytes = Buffer.byteLength(JSON.stringify(before)), afterBytes = Buffer.byteLength(JSON.stringify(after));
      assert.equal(after[0].id,before[0].id); assert.equal(after[0].type,before[0].type);
      assert.equal(+after[0].timestamp,+before[0].timestamp); assert(afterBytes < beforeBytes/100);
      console.log(JSON.stringify({ schedulerFixtureRows:1,beforeSerializedBytes:beforeBytes,afterSerializedBytes:afterBytes,devicePerformanceMeasured:false }));
    });
    await check('delivery enqueue failure rolls review back; approval and its durable job commit together',async () => {
      await reset(); const closed = await cutoff(a); assert(closed);
      const conn = await db.getConnection();
      try {
        const adapter = new Proxy(conn,{ get(target,key) {
          if (key === 'execute') return async (sql:string,values:any[]) => {
            if (sql.includes('INSERT INTO lff_attendance_delivery')) throw Error('fixture queue write failed');
            return target.execute(sql,values);
          };
          const value = Reflect.get(target,key); return typeof value === 'function' ? value.bind(target) : value;
        } });
        await assert.rejects(commitAttendanceReview(adapter,closed,'approved','9002','HR',null),/queue write failed/);
        assert.equal((await a.getAttendanceByIdFromMySql(closed.id)).approvalStatus,'pending');
        assert.equal(await commitAttendanceReview(conn,closed,'approved','9002','HR',null),true);
      } finally { conn.release(); }
      const [jobs] = await db.query<any[]>('SELECT * FROM lff_attendance_delivery');
      assert.equal(jobs.length,1); assert.equal(jobs[0].user_id,'9001'); assert.equal(jobs[0].status,'pending');
    });
    await check('independent delivery workers send once; timeout/crash remain uncertain; missing config retries without losing jobs',async () => {
      await reset(); const closed = await cutoff(a); assert(closed); await review(closed.id,'approved');
      let sends = 0; const config = async () => ({ enabled:true,endpoint:'https://fixture.invalid',apiKey:'test-only' });
      const send = (async () => { sends++; return { ok:true,status:200 }; }) as typeof fetch;
      await Promise.all([drainAttendanceDelivery(db,{ read:a.getAttendanceByIdFromMySql,config,send }),drainAttendanceDelivery(db,{ read:b.getAttendanceByIdFromMySql,config,send })]);
      assert.equal(sends,1);
      let [jobs] = await db.query<any[]>('SELECT * FROM lff_attendance_delivery'); assert.equal(jobs[0].status,'delivered');
      await db.query("UPDATE lff_attendance_delivery SET status='pending',next_attempt_at=NOW(3)");
      await drainAttendanceDelivery(db,{ read:a.getAttendanceByIdFromMySql,config:async()=>({}),send });
      [jobs] = await db.query<any[]>('SELECT * FROM lff_attendance_delivery'); assert.equal(jobs[0].status,'pending'); assert.equal(sends,1);
      await db.query('UPDATE lff_attendance_delivery SET next_attempt_at=NOW(3)');
      await drainAttendanceDelivery(db,{ read:a.getAttendanceByIdFromMySql,config,send:(async()=>{ sends++; throw Error('lost response'); }) as typeof fetch });
      await drainAttendanceDelivery(db,{ read:a.getAttendanceByIdFromMySql,config,send });
      [jobs] = await db.query<any[]>('SELECT * FROM lff_attendance_delivery'); assert.equal(jobs[0].status,'uncertain'); assert.equal(sends,2);
      await db.query("UPDATE lff_attendance_delivery SET status='sending',lease_until=DATE_SUB(NOW(3),INTERVAL 3 MINUTE)");
      await drainAttendanceDelivery(db,{ read:a.getAttendanceByIdFromMySql,config,send });
      [jobs] = await db.query<any[]>('SELECT * FROM lff_attendance_delivery'); assert.equal(jobs[0].status,'uncertain'); assert.equal(sends,2);
      const statusResponse = await fetch(url+'/api/attendance/delivery'); assert.equal(statusResponse.status,200);
      assert.equal((await statusResponse.json()).counts.uncertain,1);
      assert.equal((await fetch(url+'/api/attendance/delivery',{ headers:{ 'x-test-role':'employee' } })).status,403);
    });
    await check('queued payroll identity conflicts are held with a precise reason and make no remote request',async()=>{
      await reset(); const closed=await cutoff(a); assert(closed); await review(closed.id,'approved');
      let sends=0;
      await drainAttendanceDelivery(db,{ read:a.getAttendanceByIdFromMySql,config:async(_record,expectedOwner)=>{
        assert.equal(expectedOwner,'9001'); throw new IdentityRecoveryError('Fixture ambiguous account');
      },send:(async()=>{ sends++; return new Response(null,{ status:200 }); }) as typeof fetch });
      assert.equal(sends,0);
      const [jobs]=await db.query<any[]>('SELECT status,last_error FROM lff_attendance_delivery');
      assert.equal(jobs[0].status,'pending'); assert.equal(jobs[0].last_error,'account_identity_conflict_requires_review');
    });
    await check('payroll reconciliation HTTP is audited, idempotent and allows one winner across server instances',async()=>{
      await reset(); const closed=await cutoff(a); assert(closed); await review(closed.id,'approved');
      await db.execute("UPDATE lff_attendance_delivery SET status='uncertain',attempts=1 WHERE attendance_id=?",[closed.id]);
      const decision:ReconciliationDecision={ requestId:randomUUID(),expectedAttempts:1,action:'confirm_received',evidenceReference:'test-receipt-1',reason:'Fixture payroll receipt verified',confirmed:true };
      const send=(body:any,second=false,role='hr')=>fetch(url+(second?'/second':'')+'/api/attendance/delivery/'+closed.id+'/reconcile',{ method:'POST',headers:{ 'content-type':'application/json','x-test-role':role },body:JSON.stringify(body) });
      assert.equal((await send({ ...decision,confirmed:false })).status,400);
      assert.equal((await send(decision,false,'employee')).status,403);
      const competing={ ...decision,requestId:randomUUID(),action:'retry_not_received' };
      const results=await Promise.all([send(decision),send(competing,true)]);
      assert.deepEqual(results.map(row=>row.status).sort(),[200,409]);
      const winner=results[0].status === 200 ? decision : competing;
      const repeated=await send(winner,true); assert.equal(repeated.status,200); assert.equal((await repeated.json()).replayed,true);
      assert.equal((await send({ ...winner,reason:'Changed after save' })).status,409);
      const [audit]=await db.query<any[]>('SELECT * FROM lff_attendance_delivery_audit'); assert.equal(audit.length,1); assert.equal(audit[0].actor_id,'9002');
      const history=await fetch(url+'/api/attendance/delivery/'+closed.id+'/history'); assert.equal(history.status,200); assert.equal((await history.json()).items.length,1);
      // A new uncertain attempt needs a fresh explicit decision; the first ID cannot repeat its side effect.
      await db.execute("UPDATE lff_attendance_delivery SET status='uncertain',attempts=2 WHERE attendance_id=?",[closed.id]);
      assert.equal((await send({ ...decision,requestId:randomUUID() })).status,409);
      const retry={ ...decision,requestId:randomUUID(),expectedAttempts:2,action:'retry_not_received' };
      assert.equal((await send(retry)).status,200);
      let sends=0;
      await drainAttendanceDelivery(db,{ read:a.getAttendanceByIdFromMySql,config:async()=>({ enabled:true,endpoint:'https://fixture.invalid',apiKey:'fixture' }),send:(async()=>{ sends++; return new Response(null,{ status:200 }); }) as typeof fetch });
      assert.equal(sends,1); assert.equal((await send(retry)).status,200);
      const [jobs]=await db.query<any[]>('SELECT status,attempts FROM lff_attendance_delivery'); assert.equal(jobs[0].status,'delivered'); assert.equal(jobs[0].attempts,3);
      const found=await fetch(url+'/api/attendance/delivery?attendanceId='+closed.id); assert.equal(found.status,200);
      assert.equal((await found.json()).items[0].status,'delivered');
      await saveUserWorkspaceAccess(db,'9002',['second'],'test-admin');
      assert.equal((await (await fetch(url+'/api/attendance/delivery?attendanceId='+closed.id)).json()).items.length,0);
      await saveUserWorkspaceAccess(db,'9002',['office'],'test-admin');
    });
    await check('payroll reconciliation denies revoked scope, unapproved attendance, changed owner and active sends',async()=>{
      await reset(); const closed=await cutoff(a); assert(closed); await review(closed.id,'approved');
      await db.execute("UPDATE lff_attendance_delivery SET status='uncertain',attempts=1");
      const decision={ requestId:randomUUID(),expectedAttempts:1,action:'retry_not_received',evidenceReference:'test-case-2',reason:'Fixture nonreceipt verified',confirmed:true };
      const send=()=>fetch(url+'/api/attendance/delivery/'+closed.id+'/reconcile',{ method:'POST',headers:{ 'content-type':'application/json' },body:JSON.stringify(decision) });
      await saveUserWorkspaceAccess(db,'9002',['second'],'test-admin'); assert.equal((await send()).status,403);
      assert.equal((await fetch(url+'/api/attendance/delivery/'+closed.id+'/history')).status,403);
      await saveUserWorkspaceAccess(db,'9002',['office'],'test-admin');
      await db.execute("UPDATE lff_attendance SET requires_review=1 WHERE id=?",[closed.id]); assert.equal((await send()).status,409);
      await db.execute("UPDATE lff_attendance SET requires_review=0 WHERE id=?",[closed.id]);
      await db.execute("UPDATE lff_attendance_delivery SET user_id='changed-owner'"); assert.equal((await send()).status,409);
      await db.execute("UPDATE lff_attendance_delivery SET user_id='9001',status='sending'"); assert.equal((await send()).status,409);
      const [audit]=await db.query<any[]>('SELECT * FROM lff_attendance_delivery_audit'); assert.equal(audit.length,0);
    });
    await check('HR workspace revocation waits for an in-flight reconciliation decision to commit',async()=>{
      await reset(); const closed=await cutoff(a); assert(closed); await review(closed.id,'approved');
      await db.execute("UPDATE lff_attendance_delivery SET status='uncertain',attempts=1");
      const conn=await db.getConnection(); let release!:()=>void,entered!:()=>void;
      const held=new Promise<void>(resolve=>{ release=resolve; }),started=new Promise<void>(resolve=>{ entered=resolve; });
      try {
        const adapter=new Proxy(conn,{ get(target,key){
          if (key === 'execute') return async(sql:string,params:any[])=>{
            const result=await target.execute(sql,params);
            if (sql.includes('INSERT INTO lff_attendance_delivery_audit')) { entered(); await held; }
            return result;
          };
          const value=Reflect.get(target,key); return typeof value === 'function' ? value.bind(target) : value;
        } });
        const deciding=reconcileAttendanceDelivery(adapter,closed.id,{ id:'9002',role:'hr' },{ requestId:randomUUID(),expectedAttempts:1,action:'confirm_received',evidenceReference:'case-locked-scope',reason:'Fixture remote receipt checked',confirmed:true });
        await Promise.race([started,deciding.then(()=>{ throw Error('Decision completed before the audit barrier'); })]); let revoked=false;
        const revoking=saveUserWorkspaceAccess(db,'9002',['second'],'test-admin').then(()=>{ revoked=true; });
        try { await new Promise(resolve=>setTimeout(resolve,50)); assert.equal(revoked,false); }
        finally { release(); }
        await Promise.all([deciding,revoking]); assert.equal(revoked,true);
      } finally { release?.(); conn.release(); await saveUserWorkspaceAccess(db,'9002',['office'],'test-admin'); }
    });
    await check('failed reconciliation update rolls its audit back and the exact decision remains retryable',async()=>{
      await reset(); const closed=await cutoff(a); assert(closed); await review(closed.id,'approved');
      await db.execute("UPDATE lff_attendance_delivery SET status='uncertain',attempts=1");
      const conn=await db.getConnection();
      const decision:ReconciliationDecision={ requestId:randomUUID(),expectedAttempts:1,action:'confirm_received',evidenceReference:'test-case-3',reason:'Fixture receipt verified',confirmed:true };
      try {
        const failing=new Proxy(conn,{ get(target,key){
          if (key === 'execute') return async(sql:string,params:any[])=>{ if (sql.includes('UPDATE lff_attendance_delivery SET')) throw Error('fixture write failed'); return target.execute(sql,params); };
          const value=Reflect.get(target,key); return typeof value === 'function' ? value.bind(target) : value;
        } });
        await assert.rejects(reconcileAttendanceDelivery(failing,closed.id,{ id:'9002',role:'hr' },decision),/fixture write failed/);
        const [audit]=await db.query<any[]>('SELECT * FROM lff_attendance_delivery_audit'); assert.equal(audit.length,0);
        const [jobs]=await db.query<any[]>('SELECT status FROM lff_attendance_delivery'); assert.equal(jobs[0].status,'uncertain');
        assert.equal((await reconcileAttendanceDelivery(conn,closed.id,{ id:'9002',role:'hr' },decision)).status,'delivered');
      } finally { conn.release(); }
    });
    await check('cutoff attendance and notification enqueue commit together or both roll back',async()=>{
      await reset(); await db.execute("DELETE FROM lff_attendance_shift_events WHERE company_id='office'");
      let fail=true,broadcasts=0; const cut=new Date(Date.now()-60000),shift:any={ userId:'9001',companyId:'office',active:true };
      const close=()=>a.closeAttendanceAtShiftCutoff({ withLock:a.withAttendanceLock,enabled:async()=>true,
        findActive:a.findActiveAttendanceInMySql,broadcast:()=>{ broadcasts++; },
        withCurrentSchedule:async(work:()=>Promise<unknown>)=>{
          const conn=a.attendanceConnection.getStore(); await conn.beginTransaction();
          try { const result=await work(); await conn.commit(); return result; } catch(error){ await conn.rollback(); throw error; }
        },
        insert:async(record:any)=>{
          await a.insertAttendanceInMySql(record);
          if (fail) throw Error('fixture notification write failed');
          await queueShiftAutoCloseEvent(a.attendanceConnection.getStore(),shift,'2026-12-02',cut,'race-in');
        },
      },shift,'2026-12-02',cut,'race-in');
      await assert.rejects(close(),/notification write failed/); assert.equal(broadcasts,0);
      const [before]=await db.query<any[]>("SELECT id FROM lff_attendance WHERE type='checkout'"); assert.equal(before.length,0);
      fail=false; assert(await close()); assert.equal(broadcasts,1);
      await queueShiftAutoCloseEvent(db,shift,'2026-12-02',cut,'race-in');
      const [events]=await db.query<any[]>("SELECT * FROM lff_attendance_shift_events WHERE company_id='office'"); assert.equal(events.length,1);
      assert.equal(events[0].sent_at,null); assert.equal(events[0].cancelled_at,null); assert.equal(events[0].claim_token,null);
      await db.execute('UPDATE lff_attendance_shift_events SET cancelled_at=NOW(3) WHERE id=?',[events[0].id]);
      await queueShiftAutoCloseEvent(db,shift,'2026-12-02',cut,'race-in');
      const [revived]=await db.query<any[]>('SELECT cancelled_at FROM lff_attendance_shift_events WHERE id=?',[events[0].id]); assert.equal(revived[0].cancelled_at,null);
      await db.execute('UPDATE lff_attendance_shift_events SET sent_at=NOW(3) WHERE id=?',[events[0].id]);
      await queueShiftAutoCloseEvent(db,shift,'2026-12-02',cut,'race-in');
      const [sent]=await db.query<any[]>('SELECT sent_at FROM lff_attendance_shift_events WHERE id=?',[events[0].id]); assert(sent[0].sent_at);
    });
    await check('workspace schedule edits invalidate stale cutoff and wait while a current cutoff owns the company row',async () => {
      const settings = normalizeWorkspaceShift({ active:true,workingDays:[0,1,2,3,4,5,6],endTime:'18:00',autoCloseMinutes:120 });
      await db.execute("INSERT INTO lff_companies(id,name,legal_name,industry,headquarters,primary_branch,support_email,support_phone,attendance_zone_label,attendance_shift_json,created_at,updated_at) VALUES ('schedule-test','Fixture','Fixture','Test','Test','Test','test@example.test','','Test',?,NOW(),NOW())",[JSON.stringify(settings)]);
      const shift:any = { ...settings,userId:'9001',companyId:'schedule-test' }, date='2026-12-02';
      const oldCutoff = shiftWindow(shift,date).cutoff;
      const conn = await db.getConnection();
      try {
        await db.execute("UPDATE lff_companies SET attendance_shift_json=? WHERE id='schedule-test'",[JSON.stringify({ ...settings,endTime:'19:00' })]);
        let writes=0;
        assert.equal(await withCurrentWorkspaceSchedule(conn,shift,date,oldCutoff,async()=>{ writes++; return true; }),null); assert.equal(writes,0);
        await db.execute("UPDATE lff_companies SET attendance_shift_json=? WHERE id='schedule-test'",[JSON.stringify(settings)]);
        let release!:()=>void,entered!:()=>void;
        const started = new Promise<void>(resolve=>{ entered=resolve; });
        const held = withCurrentWorkspaceSchedule(conn,shift,date,oldCutoff,async()=>{ entered(); await new Promise<void>(resolve=>{ release=resolve; }); return true; });
        await started; let edited=false;
        const edit = db.execute("UPDATE lff_companies SET attendance_shift_json=? WHERE id='schedule-test'",[JSON.stringify({ ...settings,active:false })]).then(()=>{ edited=true; });
        await new Promise(resolve=>setTimeout(resolve,50)); assert.equal(edited,false);
        release(); await Promise.all([held,edit]); assert.equal(edited,true);
        assert.equal(await withCurrentWorkspaceSchedule(conn,shift,date,oldCutoff,async()=>true),null);
      } finally { conn.release(); }
    });
    await check('Save Access changes only reviewed aliases when the target and administrator share an email',async()=>{
      await db.query("UPDATE nmy5_user SET email='shared-access@example.test' WHERE rowid IN (9001,9002)");
      await db.query('UPDATE nmy5_user SET admin=1,statut=1 WHERE rowid=9002');
      await db.query("INSERT INTO lff_users(id,email,approval_status,role,company_id) VALUES ('save-chosen','shared-access@example.test','approved','employee','office'),('save-other','shared-access@example.test','approved','employee','office')");
      await db.query("INSERT INTO lff_access_requests(id,email,status,approved_role) VALUES ('save-request','shared-access@example.test','approved','employee'),('save-other-request','shared-access@example.test','approved','employee')");
      for(const sourceId of ['save-chosen','access_save-request']) {
        const preview=await previewIdentityResolution(db,sourceId);
        await commitIdentityResolution(db,'9002',{sourceId,requestId:randomUUID(),canonicalId:'9001',evidenceHash:preview.evidenceHash,expectedDecisionId:null,evidenceReference:'fixture-access',reason:'Verified ownership in fixture',confirmed:true});
      }
      accessReviewer={id:'9002',name:'Fixture Admin',email:'shared-access@example.test',role:'admin'};
      const response=await access();assert.equal(response.status,200,JSON.stringify(await response.json()));
      const historical=await fetch(url+'/api/users/save-chosen/access',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({role:'manager',companyIds:['second'],email:'shared-access@example.test',trackingEnabled:false,autoCheckoutEnabled:false})});
      assert.equal(historical.status,200,JSON.stringify(await historical.json()));
      const [users]=await db.query<any[]>("SELECT id,role,company_id FROM lff_users WHERE id IN ('save-chosen','save-other') ORDER BY id");
      assert.equal(users[0].role,'manager');assert.equal(users[0].company_id,'second');
      assert.equal(users[1].role,'employee');assert.equal(users[1].company_id,'office');
      const [requests]=await db.query<any[]>("SELECT id,approved_role FROM lff_access_requests WHERE id IN ('save-request','save-other-request') ORDER BY id");
      assert.equal(requests[0].approved_role,'employee');assert.equal(requests[1].approved_role,'manager');
      const self=await fetch(url+'/api/users/9002/access',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({role:'employee',companyIds:['office']})});
      assert.equal(self.status,400);
      const [reviewer]=await db.query<any[]>('SELECT admin FROM nmy5_user WHERE rowid=9002');assert.equal(reviewer[0].admin,1);
    });
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}
