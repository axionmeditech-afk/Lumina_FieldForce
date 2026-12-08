import {runVisitAssignmentChecks} from './mysql-visit-assignment';
import {runSupervisorPushChecks} from './mysql-supervisor-push';
import {runCredentialFlowChecks} from './mysql-credential-flows';
import { runAccountActionChecks } from './mysql-account-actions-checks';
import { runAuthProvisioningChecks } from './mysql-auth-provisioning';
import { runIdentityNamespaceChecks } from './mysql-identity-namespace';
import { runDiagnosticMySqlChecks } from './mysql-diagnostics-checks';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import mysql, { type Pool } from 'mysql2/promise';
import { readHistoryPage } from '../server/services/history-pagination';
import { recoverAccountIdentity } from '../server/services/identity-recovery';
import { ensureTrackingPolicyTable, saveTrackingPolicy, isTrackingEnabled } from '../server/services/tracking-policy';
import { ensureUserWorkspaceAccessTable, saveUserWorkspaceAccess, getUserWorkspaceAccess } from '../server/services/user-workspace-access';
import { persistAttendanceTransition } from '../server/services/attendance-transition';
import { runMySqlBusinessChecks } from './mysql-business-flows';
import { runConcurrentMySqlChecks } from './mysql-concurrent-flows';
import { runIdentityPushChecks } from './mysql-identity-push-checks';

// This runner never loads .env or accepts a database URL. It creates its own
// loopback-only container, random credentials and in-memory disposable database.
const exec = promisify(execFile);
const requireModule = createRequire(import.meta.url);
const runId = randomUUID();
const container = 'lff-mysql-test-' + runId.slice(0, 8);
const password = randomBytes(24).toString('hex');
const docker = async (...args: string[]) => (await exec('docker', args, {
  cwd: process.cwd(), timeout: 180_000, maxBuffer: 2_000_000,
  env: { ...process.env, MYSQL_ROOT_PASSWORD: password },
})).stdout.trim();
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function lockRuntime(pool: Pool) {
  const output = await build({ entryPoints: ['server/services/attendance-lock.ts'], bundle: true,
    write: false, platform: 'node', format: 'cjs', plugins: [{ name: 'isolated-mysql', setup(b) {
      b.onResolve({ filter: /^\.\/mysql-state$/ }, () => ({ path: './mysql-state', external: true }));
    } }] });
  const module = { exports: {} as any };
  runInNewContext(output.outputFiles[0].text, { module, exports: module.exports,
    require: (name: string) => name === './mysql-state' ? { getMySqlPool: async () => pool, isMySqlStateEnabled: () => true } : requireModule(name),
  });
  return module.exports;
}

async function main() {
  const endpoint = await docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}');
  assert.match(endpoint, /^(npipe:\/\/|unix:\/\/)/, 'Refusing a remote Docker engine');
  let pool: Pool | undefined;
  let created = false;
  const passed: string[] = [];
  const check = async (name: string, work: () => Promise<void>) => { await work(); passed.push(name); console.log('PASS ' + name); };
  try {
    await docker('run', '-d', '--name', container, '--label', 'lff.integration=' + runId,
      '--tmpfs', '/var/lib/mysql:rw,size=768m', '--memory', '1536m', '-p', '127.0.0.1::3306',
      '-e', 'MYSQL_ROOT_PASSWORD', '-e', 'MYSQL_ROOT_HOST=%', '-e', 'MYSQL_DATABASE=field_force_integration',
      'mysql:8.4@sha256:8c233bad33d520a7aae1c1e619c3a9775f4a1ba2d463d692fada04ec7f40be00', '--default-time-zone=+00:00');
    created = true;
    const details = JSON.parse(await docker('inspect', container))[0];
    assert.equal(details.Config.Labels['lff.integration'], runId);
    const binding = details.NetworkSettings.Ports['3306/tcp'][0];
    assert.equal(binding.HostIp, '127.0.0.1');
    const port = Number(binding.HostPort);
    let ready = false;
    for (let attempt = 0; attempt < 180; attempt++) {
      try {
        const connection = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', password, connectTimeout: 1000 });
        await connection.end(); ready = true; break;
      } catch { await pause(1000); }
    }
    if (!ready) {
      // Only this generated fixture container; no production logs or credentials.
      const logs = await exec('docker', ['logs', '--tail', '20', container], { timeout: 10000 });
      console.log((logs.stdout + logs.stderr).replaceAll(password, '[test password redacted]'));
      throw Error('Disposable MySQL failed to start');
    }
    pool = mysql.createPool({ host: '127.0.0.1', port, user: 'root', password, database: 'field_force_integration', timezone: '+00:00', connectionLimit: 6 });
    const db = pool;
    const [version] = await db.query<any[]>('SELECT VERSION() AS version, @@session.time_zone AS zone, UTC_TIMESTAMP(3) AS server_now');
    console.log(JSON.stringify({ mysql: version[0].version, timezone: version[0].zone, clientMinusServerClockMs: Date.now() - +new Date(version[0].server_now) }));
    assert.equal(version[0].zone, '+00:00');
    await db.query('CREATE TABLE nmy5_user (rowid INT PRIMARY KEY, email VARCHAR(255)) ENGINE=InnoDB');
    await db.query('CREATE TABLE lff_users (id VARCHAR(64) PRIMARY KEY, email VARCHAR(255), approval_status VARCHAR(16)) ENGINE=InnoDB');
    await db.query('CREATE TABLE lff_access_requests (id VARCHAR(64) PRIMARY KEY, email VARCHAR(255), status VARCHAR(16)) ENGINE=InnoDB');
    await db.query("INSERT INTO nmy5_user VALUES (51,'worker@example.test'),(52,'other@example.test')");
    await db.query("INSERT INTO lff_users VALUES ('old-app','worker@example.test','approved')");
    await db.query("INSERT INTO lff_access_requests VALUES ('req','worker@example.test','approved')");
    const source = readFileSync('server/routes/field-tracking.routes.ts', 'utf8');
    for (const table of ['lff_tracking_sessions', 'lff_tracking_points']) {
      const statement = source.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + table + ' \\([\\s\\S]*?ENGINE=InnoDB[^\\x60]+'))?.[0];
      assert.ok(statement, 'Missing production table definition: ' + table);
      await db.query(statement);
    }
    await db.query("INSERT INTO lff_tracking_sessions(id,company_id,employee_id,started_at) VALUES ('session','office','old-app','2026-12-01 04:00:00')");
    const put = async (id: string, sequence: number, captured: string, created?: Date, connection: any = db) => {
      await connection.execute('INSERT INTO lff_tracking_points(point_id,session_id,company_id,employee_id,sequence_no,latitude,longitude,accuracy,captured_at,route_eligible,created_at) VALUES (?,?,\'office\',\'old-app\',?,23,72,8,?,1,COALESCE(?,UTC_TIMESTAMP(3)))',
        [id, 'session', sequence, new Date(captured), created ?? null]);
    };
    const input = { companyId: 'office', aliases: ['51', 'old-app', 'access_req'], start: new Date('2026-12-01T00:00:00Z'), end: new Date('2026-12-02T00:00:00Z'), pageSize: 2 };
    await put('p1', 1, '2026-12-01T04:00:00Z');
    await put('p2', 2, '2026-12-01T04:00:00Z');
    await put('p3', 3, '2026-12-01T04:01:00Z');

    await check('historical aliases and canonical policy save/readback', async () => {
      const identity = await recoverAccountIdentity(db, 'access_req');
      assert.equal(identity.canonicalId, '51'); assert.ok(identity.aliases.includes('old-app'));
      await ensureTrackingPolicyTable(db); await saveTrackingPolicy(db, 'old-app', false, 'test-admin');
      assert.equal(await isTrackingEnabled(db, '51'), false);
      await db.query("INSERT INTO nmy5_user VALUES (53,'worker@example.test')");
      await assert.rejects(recoverAccountIdentity(db, 'old-app'), /Ambiguous/);
      assert.deepEqual((await recoverAccountIdentity(db, '51')).aliases, ['51', 'dolibarr_51']);
      await db.query('DELETE FROM nmy5_user WHERE rowid=53');
    });
    await runIdentityNamespaceChecks(db, check);
    await check('paged SQL preserves timestamp ties and scopes', async () => {
      const first = await readHistoryPage(db, input);
      const last = await readHistoryPage(db, { ...input, cursor: first.pagination.nextCursor! });
      assert.deepEqual([...first.rows, ...last.rows].map((row) => row.sequence_no), [1, 2, 3]);
      await assert.rejects(readHistoryPage(db, { ...input, companyId: 'other', cursor: first.pagination.nextCursor! }), /changed or expired/);
    });
    await check('incremental SQL finds late offline captures and unchanged revisions', async () => {
      const first = await readHistoryPage(db, { ...input, pageSize: 10 });
      await pause(5); await put('offline', 4, '2026-12-01T03:00:00Z');
      const delta = await readHistoryPage(db, { ...input, revision: first.pagination.revision, delta: true });
      assert.equal(delta.pagination.sourceTotal, 4); assert.deepEqual(delta.rows.map((row) => row.sequence_no), [4]);
      const unchanged = await readHistoryPage(db, { ...input, revision: delta.pagination.revision, delta: true });
      assert.equal(unchanged.unchanged, true); assert.equal(unchanged.rows.length, 0);
    });
    await check('heartbeat SQL resolves historical owners without regressing last fix or accuracy', async () => {
      const heartbeatSource = source.slice(source.indexOf("app.post('/api/field-tracking/heartbeat'"));
      const statement = heartbeatSource.match(/UPDATE lff_tracking_sessions[\s\S]*?status='active'/)?.[0];
      assert.ok(statement);
      const aliases = (await recoverAccountIdentity(db, '51')).aliases;
      const sql = statement.replace(/\$\{identity\.aliases[^}]+\}/, aliases.map(() => '?').join(','));
      const update = async (captured: Date | null, accuracy: number | null, owners = aliases, company = 'office') => {
        const [result] = await db.execute<any>(sql, [captured, captured, accuracy, captured, captured,
          'stationary', 0, null, 'stationary', 'session', ...owners, company]);
        return result.affectedRows;
      };
      const current = new Date('2026-12-01T05:00:00Z');
      assert.equal(await update(current, 8), 1);
      await update(new Date('2026-12-01T04:00:00Z'), 60);
      await update(null, 70);
      const [rows] = await db.query<any[]>("SELECT last_location_at,last_accuracy FROM lff_tracking_sessions WHERE id='session'");
      assert.equal(rows[0].last_location_at.toISOString(), current.toISOString());
      assert.equal(Number(rows[0].last_accuracy), 8);
      assert.equal(await update(current, 8, aliases.map(() => 'unrelated')), 0);
      assert.equal(await update(current, 8, aliases, 'other'), 0);
    });
    await check('late transaction commit forces snapshot restart and releases connection', async () => {
      const writer = await db.getConnection();
      try {
        await writer.beginTransaction();
        await put('late-commit', 5, '2026-12-01T02:00:00Z', undefined, writer);
        const before = await readHistoryPage(db, input);
        await writer.commit();
        await assert.rejects(readHistoryPage(db, { ...input, cursor: before.pagination.nextCursor! }), { code: 'HISTORY_CHANGED' });
        assert.equal((await readHistoryPage(db, input)).pagination.total, 5);
      } finally { writer.release(); }
    });
    await check('workspace and tracking policy writes share rollback', async () => {
      await ensureUserWorkspaceAccessTable(db);
      await saveUserWorkspaceAccess(db, '51', ['office'], 'test-admin');
      const connection = await db.getConnection();
      try {
        await connection.beginTransaction();
        await saveTrackingPolicy(connection as unknown as Pool, '51', true, 'test-admin');
        await saveUserWorkspaceAccess(connection as unknown as Pool, '51', ['other'], 'test-admin');
        await connection.rollback();
      } finally { connection.release(); }
      assert.equal(await isTrackingEnabled(db, '51'), false);
      assert.deepEqual((await getUserWorkspaceAccess(db, '51'))?.companyIds, ['office']);
    });
    await check('attendance workspace transition rollback and success', async () => {
      await db.query('CREATE TABLE transition_fixture (id VARCHAR(64) PRIMARY KEY) ENGINE=InnoDB');
      const connection = await db.getConnection();
      const records: any[] = [{ id: 'old-close' }, { id: 'new-checkin' }];
      try {
        await assert.rejects(persistAttendanceTransition(records, connection, async (record) => {
          await connection.execute('INSERT INTO transition_fixture VALUES (?)', [record.id]);
          if (record.id === 'new-checkin') throw Error('simulated failure');
        }), /simulated failure/);
        const [rows] = await db.query<any[]>('SELECT * FROM transition_fixture'); assert.equal(rows.length, 0);
        await persistAttendanceTransition(records, connection, async (record) => { await connection.execute('INSERT INTO transition_fixture VALUES (?)', [record.id]); });
      } finally { connection.release(); }
      const [rows] = await db.query<any[]>('SELECT * FROM transition_fixture'); assert.equal(rows.length, 2);
    });
    await check('independent runtimes serialize alias attendance work and release failed locks', async () => {
      const a = await lockRuntime(db), b = await lockRuntime(db);
      let unblock!: () => void, started!: () => void;
      const blocked = new Promise<void>((resolve) => { unblock = resolve; });
      const entered = new Promise<void>((resolve) => { started = resolve; });
      let secondEntered = false;
      const first = assert.rejects(a.withAttendanceLock('old-app', async () => { started(); await blocked; throw Error('write failed'); }), /write failed/);
      await Promise.race([entered, first.then(() => { throw Error('First lock did not enter'); })]);
      const second = b.withAttendanceLock('51', async () => { secondEntered = true; });
      await pause(100); assert.equal(secondEntered, false); unblock(); await Promise.all([first, second]);
      const lockName = 'attendance:' + createHash('sha256').update('51').digest('hex').slice(0, 48);
      const [free] = await db.query<any[]>('SELECT IS_FREE_LOCK(?) AS free', [lockName]); assert.equal(Number(free[0].free), 1);
    });
    await runDiagnosticMySqlChecks(db, check);
    if (process.argv.includes('--diagnostics-only')) {
      console.log(JSON.stringify({ passed: passed.length, diagnosticsOnly: true, productionDatabaseUsed: false }));
      return;
    }
    await runMySqlBusinessChecks(db, check);
    await runConcurrentMySqlChecks(db, check);
    await runIdentityPushChecks(db, check);
    await runAccountActionChecks(db, check);
    await runAuthProvisioningChecks(db, check);
    await runCredentialFlowChecks(db, check);
    await runSupervisorPushChecks(db, check);
    await runVisitAssignmentChecks(db, check);
    const [plan] = await db.query<any[]>('EXPLAIN SELECT session_id,sequence_no FROM lff_tracking_points WHERE company_id=? AND employee_id IN (?,?) AND captured_at>=? AND captured_at<? ORDER BY captured_at,session_id,sequence_no LIMIT 2001', ['office', '51', 'old-app', input.start, input.end]);
    console.log(JSON.stringify({ queryPlan: plan.map((row) => ({ table: row.table, type: row.type, key: row.key, rows: row.rows, extra: row.Extra })) }));
    console.log(JSON.stringify({ passed: passed.length, checks: passed, productionDatabaseUsed: false }));
  } finally {
    if (pool) await pool.end();
    if (created) {
      const label = await docker('inspect', '--format', '{{index .Config.Labels "lff.integration"}}', container);
      assert.equal(label, runId, 'Refusing to remove an unowned container');
      await docker('rm', '--force', container);
      console.log('Removed owned disposable MySQL container.');
    }
  }
}

main().catch((error) => { console.error('MySQL integration failed:', error instanceof Error ? error.message : 'unknown error'); process.exitCode = 1; });
