import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import * as schema from '../../lib/field-tracking/diagnostic-history';
const requireModule = createRequire(import.meta.url);
export const diagnosticFixture = (overrides: Partial<schema.DiagnosticSample> = {}): schema.DiagnosticSample => ({
  id: 'observation', sessionId: 'session', employeeId: 'old-app', companyId: 'office',
  observedAt: '2026-12-03T05:10:00.000Z', sessionStartedAt: '2026-12-03T05:00:00.000Z', attendanceStartedAt: '2026-12-03T05:00:00.000Z',
  heartbeatAt: null, localRetentionDropped: 0, capture: null, pendingPoints: 3, oldestPendingAt: '2026-12-03T05:01:00.000Z', upload: null,
  environment: { registration: 'unknown', foreground: 'unknown', background: 'unknown', services: 'unknown', foregroundService: 'unobserved', batteryOptimization: 'unobserved' },
  ...overrides,
});
export function loadDiagnosticModule(path: string, adapters: Record<string, unknown>) {
  const module = { exports: {} as any };
  runInNewContext(transformSync(readFileSync(path, 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Date, Error, Promise, URLSearchParams, setTimeout, clearTimeout,
    require: (name: string) => {
      if (name in adapters) return adapters[name];
      throw Error('Unexpected dependency: ' + name);
    },
  });
  return module.exports;
}
export async function diagnosticSqlite() {
  const sqlite = new DatabaseSync(':memory:');
  const adapter: any = {
    execAsync: async (sql: string) => sqlite.exec(sql),
    runAsync: async (sql: string, ...args: any[]) => sqlite.prepare(sql).run(...args),
    getFirstAsync: async (sql: string, ...args: any[]) => sqlite.prepare(sql).get(...args),
    getAllAsync: async (sql: string, ...args: any[]) => sqlite.prepare(sql).all(...args),
    withExclusiveTransactionAsync: async (work: any) => {
      sqlite.exec('BEGIN IMMEDIATE');
      try { const result = await work(adapter); sqlite.exec('COMMIT'); return result; }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  };
  const reopen = () => loadDiagnosticModule('lib/field-tracking/tracking/database.ts', {
    'expo-sqlite': { openDatabaseAsync: async () => adapter },
    './capture-archive': requireModule('../../lib/field-tracking/tracking/capture-archive'),
    './upload-diagnostics': requireModule('../../lib/field-tracking/tracking/upload-diagnostics'),
  });
  const db = reopen();
  await db.createSession({ id: 'session', employeeId: 'old-app', companyId: 'office', startedAt: '2026-12-03T05:00:00.000Z', endedAt: null, status: 'active' });
  const outbox = loadDiagnosticModule('lib/field-tracking/tracking/diagnostic-database.ts', { './database': db, '../diagnostic-history': schema });
  return { sqlite, db, outbox, reopen };
}
