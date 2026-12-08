import assert from 'node:assert/strict';
import {canonicalAccountId,IdentityRecoveryError} from '../server/services/identity-recovery';
import {withProvisioningLock,provisioningConnection} from '../server/services/provisioning-lock';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { transformSync } from 'esbuild';
import express from 'express';
import type { Pool } from 'mysql2/promise';
import { registerCompanyRoutes } from '../server/routes/companies.routes';
import { registerTrackingPolicyRoutes } from '../server/routes/tracking-policy.routes';
import { registerAutoCheckoutPolicyRoutes } from '../server/routes/auto-checkout-policy.routes';
import { normalizeWorkspaceShift } from '../server/services/attendance-shifts';
import { ensureCompanyColumns } from '../server/services/company-schema';
import { selectAccountIdentity } from '../server/services/account-identity';
import { migrateAccountPolicies, ensureAccountPolicyTables } from '../server/services/account-policy-migration';
import { ensureAutoCheckoutPolicyTable } from '../server/services/auto-checkout-policy';

// Compile explicitly selected real route helpers, without evaluating routes.ts
// module startup, environment loading, production connections or schedulers.
function businessRuntime(pool: Pool) {
  const source = readFileSync('server/routes.ts', 'utf8');
  const ast = ts.createSourceFile('routes.ts', source, ts.ScriptTarget.Latest, true);
  const names = ['normalizeEmail', 'normalizeWhitespace', 'normalizeCompanyName', 'getCompanyIdFromName',
    'companyProfileFromRow', 'normalizeCompanyProfilePayload', 'ensureCompaniesTableInMySql',
    'upsertCompanyProfileInMySql', 'updateCompanyProfileInMySql', 'migrateLegacyCompaniesStateToMySql', 'listCompanyProfilesFromMySqlRaw',
    'listCompaniesFromMySql', 'persistCompaniesLegacyStateFromMySql', 'toIsoTimestamp', 'parseIsoDate',
    'upsertAuthUserInMySql', 'upsertAuthUserInMySqlUnlocked', 'normalizeLoginKey', 'buildLoginFromEmailAndName', 'isLikelyMd5', 'resolveApprovalStatus'];
  const functions = names.map((name) => {
    const node = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.ok(node, 'Missing real business helper: ' + name); return node.getText(ast);
  }).join('\n');
  const module = { exports: {} as any };
  const code = transformSync('let companiesTableEnsured=false, legacyCompaniesStateMigrated=false;\n' + functions
    + '\nmodule.exports = {' + names.join(',') + '};', { loader: 'ts', format: 'cjs' }).code;
  runInNewContext(code, { module, exports: module.exports, Date, Error, console,
    DEFAULT_COMPANY_NAME: 'Test Office', DEFAULT_COMPANY_ID: 'test-office',
    normalizeWorkspaceShift, ensureCompanyColumns, selectAccountIdentity, migrateAccountPolicies,ensureAccountPolicyTables,canonicalAccountId,IdentityRecoveryError,withProvisioningLock,provisioningConnection,
    isMySqlStateEnabled: () => true, getMySqlPool: async () => pool,
    getMySqlStateValue: async (key: string) => { const [rows] = await pool.query<any[]>('SELECT value FROM business_state WHERE id=?', [key]); return rows[0]?.value ?? null; },
    setMySqlStateValue: async (key: string, value: string) => { await pool.execute('INSERT INTO business_state VALUES (?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)', [key, value]); },
    parseJsonText: JSON.parse,
  });
  return module.exports;
}

export async function runMySqlBusinessChecks(db: Pool, check: (name: string, work: () => Promise<void>) => Promise<void>) {
  await db.query('CREATE TABLE business_state (id VARCHAR(64) PRIMARY KEY, value LONGTEXT) ENGINE=InnoDB');
  const runtime = businessRuntime(db);
  await check('workspace shift HTTP create/edit/reopen uses real MySQL and current production storage helpers', async () => {
    await runtime.ensureCompaniesTableInMySql();
    // Reproduce the former MySQL-incompatible syntax inside the isolated DB only.
    await assert.rejects(db.execute('ALTER TABLE lff_companies ADD COLUMN IF NOT EXISTS attendance_shift_json TEXT NULL'), { code: 'ER_PARSE_ERROR' });
    const app = express(); app.use(express.json());
    registerCompanyRoutes(app, { ...runtime, randomUUID,
      requireAuth: (_req: any, _res: any, next: any) => next(),
      requireRoles: () => (req: any, res: any, next: any) => req.headers['x-role'] === 'admin' ? next() : res.sendStatus(403),
      firstString: (value: unknown) => String(value ?? ''),
      isMySqlStateEnabled: () => true, getMySqlPool: async () => db,
    });
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert(address && typeof address !== 'string');
    const send = async (path: string, data: any, method = 'PUT', role = 'admin') => {
      const response = await fetch('http://127.0.0.1:' + address.port + '/api/companies' + path,
        { method, headers: { 'content-type': 'application/json', 'x-role': role }, body: JSON.stringify(data) });
      return { status: response.status, body: await response.json().catch(() => null) };
    };
    try {
      const shift = normalizeWorkspaceShift({ active: true, startTime: '20:00', endTime: '06:00', workingDays: [1, 3, 5] });
      const created = await send('', { name: 'Integration Office', attendanceShift: shift }, 'POST');
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = created.body.id;
      const edited = { ...shift, startTime: '21:30', workingDays: [2, 4] };
      assert.equal((await send('/' + id, { attendanceShift: edited })).status, 200);
      assert.equal((await send('/' + id, { name: 'Integration Renamed' })).status, 200);
      for (const invalid of [null, false, { ...edited, startTime: '25:00' }]) assert.equal((await send('/' + id, { attendanceShift: invalid })).status, 400);
      assert.equal((await send('/' + id, { attendanceShift: shift }, 'PUT', 'employee')).status, 403);
      const reopened = businessRuntime(db);
      const rows = await reopened.listCompaniesFromMySql();
      assert.deepEqual(JSON.parse(JSON.stringify(rows.find((row: any) => row.id === id).attendanceShift)), edited);
      const [legacy] = await db.query<any[]>('SELECT value FROM business_state WHERE id=?', ['@trackforce_companies']);
      assert.deepEqual(JSON.parse(legacy[0].value).find((row: any) => row.id === id).attendanceShift, edited);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
  await check('company additive migration survives missing columns, concurrent starts and preserves shift data', async () => {
    await db.execute('ALTER TABLE lff_companies DROP COLUMN weekend_days');
    await Promise.all([ensureCompanyColumns(db), ensureCompanyColumns(db)]);
    const [rows] = await db.query<any[]>('SELECT attendance_shift_json FROM lff_companies');
    assert.equal(JSON.parse(rows[0].attendance_shift_json).startTime, '21:30');
  });
  await check('concurrent partial workspace edits preserve both the new schedule and unrelated fields', async () => {
    const [rows] = await db.query<any[]>('SELECT id FROM lff_companies LIMIT 1');
    const id = rows[0].id;
    const edited = normalizeWorkspaceShift({ active:true,startTime:'09:15',endTime:'18:15',workingDays:[1,2,3,4,5] });
    await Promise.all([
      businessRuntime(db).updateCompanyProfileInMySql(id,{ attendanceShift:edited }),
      businessRuntime(db).updateCompanyProfileInMySql(id,{ name:'Concurrent name' }),
    ]);
    const [saved] = await db.query<any[]>('SELECT name,attendance_shift_json FROM lff_companies WHERE id=?',[id]);
    assert.equal(saved[0].name,'Concurrent name');
    assert.deepEqual(JSON.parse(saved[0].attendance_shift_json),edited);
  });
  await ensureAutoCheckoutPolicyTable(db);
  await db.query("ALTER TABLE nmy5_user MODIFY rowid INT NOT NULL AUTO_INCREMENT, ADD login VARCHAR(255) UNIQUE, ADD firstname VARCHAR(255), ADD lastname VARCHAR(255), ADD pass_crypted VARCHAR(255), ADD admin INT, ADD employee INT, ADD statut INT, ADD entity INT, ADD office_phone VARCHAR(100), ADD user_mobile VARCHAR(100), ADD datec DATETIME, ADD tms DATETIME");
  await check('actual account creation migrates request policies/access, preserves canonical saves and retries without duplicates', async () => {
    await db.query("INSERT INTO lff_users VALUES ('new-app','new@example.test','approved')");
    await db.query("INSERT INTO lff_access_requests VALUES ('new-req','new@example.test','approved')");
    for (const table of ['lff_tracking_policy', 'lff_auto_checkout_policy']) {
      await db.execute(`INSERT INTO ${table}(user_id,enabled,updated_by) VALUES ('access_new-req',0,'test-admin')`);
    }
    await db.execute("INSERT INTO lff_user_workspace_access(user_id,company_ids_json,updated_by) VALUES ('access_new-req','[\"office\",\"second\"]','test-admin')");
    const record = { user: { id: 'new-app', name: 'Integration Worker', email: 'new@example.test', role: 'employee', login: 'integration-worker' }, approvalStatus: 'approved' };
    await runtime.upsertAuthUserInMySql(record);
    const [users] = await db.query<any[]>("SELECT rowid FROM nmy5_user WHERE email='new@example.test'");
    assert.equal(users.length, 1); const id = String(users[0].rowid);
    for (const table of ['lff_tracking_policy', 'lff_auto_checkout_policy']) {
      const [rows] = await db.query<any[]>(`SELECT enabled FROM ${table} WHERE user_id=?`, [id]); assert.equal(rows[0].enabled, 0);
    }
    const [access] = await db.query<any[]>('SELECT company_ids_json FROM lff_user_workspace_access WHERE user_id=?', [id]);
    assert.deepEqual(JSON.parse(access[0].company_ids_json), ['office', 'second']);
    await db.execute('UPDATE lff_tracking_policy SET enabled=1 WHERE user_id=?', [id]);
    await runtime.upsertAuthUserInMySql(record);
    const [again] = await db.query<any[]>("SELECT rowid FROM nmy5_user WHERE email='new@example.test'"); assert.equal(again.length, 1);
    const [policy] = await db.query<any[]>('SELECT enabled FROM lff_tracking_policy WHERE user_id=?', [id]); assert.equal(policy[0].enabled, 1);
  });
  await check('policy migration conflict rolls back all copied tables and remains recoverable after review', async () => {
    await db.query("INSERT INTO nmy5_user(email,login) VALUES ('conflict@example.test','conflict-test')");
    const [users] = await db.query<any[]>("SELECT rowid FROM nmy5_user WHERE email='conflict@example.test'"); const id = String(users[0].rowid);
    await db.query("INSERT INTO lff_users VALUES ('conflict-app','conflict@example.test','approved')");
    await db.query("INSERT INTO lff_access_requests VALUES ('conflict-req','conflict@example.test','approved')");
    await db.query("INSERT INTO lff_tracking_policy(user_id,enabled) VALUES ('conflict-app',0)");
    await db.query("INSERT INTO lff_auto_checkout_policy(user_id,enabled,updated_at) VALUES ('conflict-app',0,'2026-12-01'),('access_conflict-req',1,'2026-12-01')");
    await assert.rejects(migrateAccountPolicies(db, id, 'conflict@example.test', 'conflict-app'), /conflict/);
    const [rolledBack] = await db.query<any[]>('SELECT * FROM lff_tracking_policy WHERE user_id=?', [id]); assert.equal(rolledBack.length, 0);
    await db.execute('INSERT INTO lff_auto_checkout_policy(user_id,enabled) VALUES (?,0)', [id]); // Explicit test-admin decision.
    await migrateAccountPolicies(db, id, 'conflict@example.test', 'conflict-app');
    const [saved] = await db.query<any[]>('SELECT enabled FROM lff_tracking_policy WHERE user_id=?', [id]); assert.equal(saved[0].enabled, 0);
  });
  await check('concurrent provisioning runtimes create one canonical account and return its ID; retries preserve identity',async()=>{
    const make=()=>({user:{id:'pending-concurrent',email:'provision-concurrent@example.test',login:'provision-concurrent',name:'Fixture',role:'employee'},approvalStatus:'approved'});
    const first=make(),second=make();
    await Promise.all([businessRuntime(db).upsertAuthUserInMySql(first),businessRuntime(db).upsertAuthUserInMySql(second)]);
    const [rows]=await db.query<any[]>("SELECT rowid FROM nmy5_user WHERE email='provision-concurrent@example.test'");
    assert.equal(rows.length,1);assert.equal(first.user.id,String(rows[0].rowid));assert.equal(second.user.id,first.user.id);
    await runtime.upsertAuthUserInMySql(first);assert.equal(first.user.id,second.user.id);
    await db.query('DELETE FROM nmy5_user WHERE rowid=?',[first.user.id]);
    await assert.rejects(runtime.upsertAuthUserInMySql(first),/no longer exists/);
    const [remaining]=await db.query<any[]>("SELECT rowid FROM nmy5_user WHERE email='provision-concurrent@example.test'");assert.equal(remaining.length,0);
  });
  await check('account provisioning and policy migration roll back together; failed retries cannot leave a new admin or publish an uncommitted ID',async()=>{
    const record={user:{id:'atomic-app',email:'atomic-provision@example.test',login:'atomic-provision',name:'Atomic Fixture',role:'employee'},approvalStatus:'approved'};
    await db.query("INSERT INTO lff_tracking_policy(user_id,enabled) VALUES ('atomic-app',0)");
    await assert.rejects(runtime.upsertAuthUserInMySql(record),/ownership cannot be verified/);
    assert.equal(record.user.id,'atomic-app');
    const [absent]=await db.query<any[]>("SELECT rowid FROM nmy5_user WHERE email='atomic-provision@example.test'");assert.equal(absent.length,0);
    await db.query("INSERT INTO lff_users(id,email,approval_status) VALUES ('atomic-app','atomic-provision@example.test','approved')");
    await runtime.upsertAuthUserInMySql(record);assert.match(record.user.id,/^\d+$/);
    await db.query("INSERT INTO lff_tracking_policy(user_id,enabled) VALUES ('unverified-atomic',1)");
    const stale={...record,user:{...record.user,id:'unverified-atomic',role:'admin'}};
    await assert.rejects(runtime.upsertAuthUserInMySql(stale),/ownership cannot be verified/);
    const [saved]=await db.query<any[]>('SELECT admin FROM nmy5_user WHERE rowid=?',[record.user.id]);assert.equal(saved[0].admin,0);
    const [policy]=await db.query<any[]>('SELECT enabled FROM lff_tracking_policy WHERE user_id=?',[record.user.id]);assert.equal(policy[0].enabled,0);
  });
  await check('no-workspace provisioning and same-login different-email creation remain separate and retryable', async () => {
    const record = { user: { id: 'unassigned-app', name: 'Unassigned Test', email: 'unassigned@example.test', login: 'integration-worker', role: 'employee' }, approvalStatus: 'approved' };
    await runtime.upsertAuthUserInMySql(record); await runtime.upsertAuthUserInMySql(record);
    const [users] = await db.query<any[]>("SELECT rowid,email,login FROM nmy5_user WHERE email IN ('new@example.test','unassigned@example.test')");
    assert.equal(users.length, 2); assert.notEqual(users[0].login, users[1].login);
    const unassigned = users.find((row) => row.email === 'unassigned@example.test');
    const [access] = await db.query<any[]>('SELECT company_ids_json FROM lff_user_workspace_access WHERE user_id=?', [String(unassigned.rowid)]);
    assert.equal(access.length, 0, 'account creation must not invent workspace access');
  });
  await check('legacy policy HTTP endpoints return canonical identity and retain admin-only persistence', async () => {
    const [users] = await db.query<any[]>("SELECT rowid FROM nmy5_user WHERE email='new@example.test'"); const id = String(users[0].rowid);
    const app = express(); app.use(express.json());
    const deps = { getMySqlPool: async () => db, listEmployeesFromMySql: async () => [],
      requireAuth: (req: any, _res: any, next: any) => { req.auth = { sub: id, role: req.headers['x-role'] }; next(); },
      requireRoles: () => (req: any, res: any, next: any) => req.auth.role === 'admin' ? next() : res.sendStatus(403) };
    registerTrackingPolicyRoutes(app, deps); registerAutoCheckoutPolicyRoutes(app, deps);
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    try {
      for (const route of ['tracking-policies', 'auto-checkout-policies']) {
        for (const alias of ['new-app', 'access_new-req', 'dolibarr_' + id]) {
          const response = await fetch(base + '/api/admin/' + route + '/' + alias, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-role': 'admin' }, body: JSON.stringify({ enabled: false }) });
          assert.equal(response.status, 200); const body = await response.json(); assert.equal(body.userId, id); assert.equal(body.enabled, false);
        }
        const denied = await fetch(base + '/api/admin/' + route + '/' + id, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-role': 'employee' }, body: JSON.stringify({ enabled: true }) });
        assert.equal(denied.status, 403);
      }
      for (const path of ['/api/field-tracking/policy', '/api/attendance/auto-checkout-policy']) {
        const response = await fetch(base + path, { headers: { 'x-role': 'employee' } });
        assert.equal(response.status, 200); assert.equal((await response.json()).enabled, false);
      }
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
  await check('connection loss during policy copy rolls back database writes and a fresh retry succeeds', async () => {
    await db.query("INSERT INTO nmy5_user(email,login) VALUES ('loss@example.test','loss-test')");
    const [users] = await db.query<any[]>("SELECT rowid FROM nmy5_user WHERE email='loss@example.test'"); const id = String(users[0].rowid);
    await db.query("INSERT INTO lff_users VALUES ('loss-app','loss@example.test','approved')");
    await db.query("INSERT INTO lff_tracking_policy(user_id,enabled) VALUES ('loss-app',0)");
    const connection = await db.getConnection();
    const [connectionRows] = await connection.query<any[]>('SELECT CONNECTION_ID() AS id');
    const connectionId = Number(connectionRows[0].id); assert.ok(Number.isSafeInteger(connectionId));
    let killed = false;
    const failingConnection = new Proxy(connection, { get(target, property) {
      if (property === 'execute') return async (sql: string, params: any[]) => {
        const result = await target.execute(sql, params);
        if (!killed && sql.includes('INSERT INTO lff_tracking_policy')) {
          killed = true;
          await db.query('KILL CONNECTION ' + connectionId); // Only our owned test connection in the disposable DB.
          throw Error('simulated connection loss');
        }
        return result;
      };
      const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const failingPool = new Proxy(db, { get(target, property) {
      if (property === 'getConnection') return async () => failingConnection;
      const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
    } });
    await assert.rejects(migrateAccountPolicies(failingPool, id, 'loss@example.test', 'loss-app'));
    assert.equal(killed, true);
    const [rows] = await db.query<any[]>('SELECT * FROM lff_tracking_policy WHERE user_id=?', [id]); assert.equal(rows.length, 0);
    await migrateAccountPolicies(db, id, 'loss@example.test', 'loss-app');
    const [saved] = await db.query<any[]>('SELECT enabled FROM lff_tracking_policy WHERE user_id=?', [id]); assert.equal(saved[0].enabled, 0);
  });
  await check('policy migration rejects occupied numeric aliases and unverified previous-owner policies', async () => {
    const [users] = await db.query<any[]>("SELECT rowid FROM nmy5_user WHERE email='new@example.test'"); const id = String(users[0].rowid);
    await db.query("INSERT INTO lff_users VALUES ('52','new@example.test','approved')");
    try { await assert.rejects(migrateAccountPolicies(db, id, 'new@example.test', 'new-app'), /conflicts with a current account/); }
    finally { await db.query("DELETE FROM lff_users WHERE id='52'"); }
    await db.query("INSERT INTO lff_tracking_policy(user_id,enabled) VALUES ('unverified-owner',1)");
    await assert.rejects(migrateAccountPolicies(db, id, 'new@example.test', 'unverified-owner'), /ownership cannot be verified/);
    const [rows] = await db.query<any[]>('SELECT enabled FROM lff_tracking_policy WHERE user_id=?', [id]); assert.equal(rows[0].enabled, 0);
  });
}
