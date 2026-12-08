import type { Pool } from 'mysql2/promise';
import { diagnosticSampleSchema, type DiagnosticSample } from '@/lib/field-tracking/diagnostic-history';
import { mapKpiPoint, isHistoricalRoutePoint } from '@/lib/field-tracking/history-metrics';

/** Independent bounded storage check; returns counts only, never coordinates. */
export async function inspectStoredGap(pool: Pool, scope: { companyId: string; aliases: string[]; from: Date; to: Date; sessionId?: string }) {
  if (!scope.aliases.length) throw Error('diagnostic_owner_required');
  const [rows] = await pool.execute<any[]>(`SELECT session_id,sequence_no,latitude,longitude,accuracy,speed,captured_at,route_eligible,rejection_reason,mocked
    FROM lff_tracking_points WHERE company_id=? AND employee_id IN (${scope.aliases.map(()=>'?').join(',')})
      AND captured_at>? AND captured_at<? ${scope.sessionId ? 'AND session_id=?' : ''}
    ORDER BY captured_at,session_id,sequence_no LIMIT 501`,
  [scope.companyId,...scope.aliases,scope.from,scope.to,...(scope.sessionId ? [scope.sessionId] : [])]);
  const inspected = rows.slice(0,500);
  return { inspectedPoints: inspected.length, usablePoints: inspected.filter(row => !Number(row.mocked) && isHistoricalRoutePoint(mapKpiPoint(row))).length,
    complete: rows.length <= 500, checkedAt: new Date().toISOString() };
}

export const DIAGNOSTIC_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS lff_tracking_diagnostics (
  row_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sample_id VARCHAR(128) NOT NULL, session_id VARCHAR(128) NOT NULL,
  employee_id VARCHAR(128) NOT NULL, company_id VARCHAR(128) NOT NULL,
  observed_at DATETIME(3) NOT NULL, payload JSON NOT NULL, received_at DATETIME(3) NOT NULL,
  UNIQUE KEY uq_diagnostic_sample (sample_id),
  KEY idx_diagnostic_scope (company_id, employee_id, observed_at, row_id),
  KEY idx_diagnostic_expiry (observed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
const initialized = new WeakMap<Pool, Promise<void>>();
export async function ensureDiagnosticTable(pool: Pool): Promise<void> {
  let pending = initialized.get(pool);
  if (!pending) {
    pending = pool.execute(DIAGNOSTIC_SCHEMA_SQL).then(() => undefined).catch(error => { initialized.delete(pool); throw error; });
    initialized.set(pool, pending);
  }
  await pending;
}
const sqlTime = (at: string) => new Date(at).toISOString().slice(0,23).replace('T',' ');

export async function storeDiagnosticSamples(pool: Pool, samples: DiagnosticSample[], now = Date.now()): Promise<string[]> {
  samples = samples.map(sample => diagnosticSampleSchema.parse(sample));
  await ensureDiagnosticTable(pool);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    for (const sample of samples) {
      if (Date.parse(sample.observedAt) < now - 30*86400000) continue; // Expired optional metadata, never route points.
      await connection.execute(`INSERT INTO lff_tracking_diagnostics(sample_id,session_id,employee_id,company_id,observed_at,payload,received_at)
        VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE sample_id=sample_id`,
      [sample.id,sample.sessionId,sample.employeeId,sample.companyId,sqlTime(sample.observedAt),JSON.stringify(sample),sqlTime(new Date(now).toISOString())]);
      const [rows] = await connection.execute<any[]>('SELECT employee_id,company_id,payload FROM lff_tracking_diagnostics WHERE sample_id=? FOR UPDATE',[sample.id]);
      const row = rows[0];
      const stored = typeof row?.payload === 'string' ? JSON.parse(row.payload) : row?.payload;
      const parsed = diagnosticSampleSchema.safeParse(stored);
      if (!row || String(row.employee_id)!==sample.employeeId || String(row.company_id)!==sample.companyId
        || !parsed.success || JSON.stringify(parsed.data)!==JSON.stringify(sample)) throw Error('diagnostic_id_conflict');
    }
    await connection.execute('DELETE FROM lff_tracking_diagnostics WHERE observed_at<? LIMIT 1000',[sqlTime(new Date(now-30*86400000).toISOString())]);
    await connection.commit(); return samples.map(sample => sample.id);
  } catch(error) { await connection.rollback().catch(()=>undefined);throw error; }
  finally { connection.release(); }
}

export async function readDiagnosticPage(pool: Pool, scope: { companyId: string; aliases: string[]; start: Date; end: Date; after: number; snapshot?: number; total?: number }) {
  await ensureDiagnosticTable(pool);
  if (!scope.aliases.length) throw Error('diagnostic_owner_required');
  const connection = await pool.getConnection();
  try {
  await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await connection.beginTransaction();
  const where = `company_id=? AND employee_id IN (${scope.aliases.map(()=>'?').join(',')}) AND observed_at>=? AND observed_at<?`;
  const params = [scope.companyId,...scope.aliases,new Date(Math.max(+scope.start,Date.now()-30*86400000)),scope.end];
  let snapshot = scope.snapshot;
  if (snapshot == null) {
    const [rows] = await connection.execute<any[]>('SELECT COALESCE(MAX(row_id),0) AS snapshot FROM lff_tracking_diagnostics WHERE '+where, params);
    snapshot = Number(rows[0]?.snapshot ?? 0);
  }
  const [counts] = await connection.execute<any[]>('SELECT COUNT(*) AS n FROM lff_tracking_diagnostics WHERE '+where+' AND row_id<=?', [...params,snapshot]);
  const total = Number(counts[0].n);
  // An earlier auto-increment ID may commit after page one; never silently skip it.
  if (scope.total != null && scope.total !== total) throw Error('diagnostic_history_changed');
  const [rows] = await connection.execute<any[]>('SELECT row_id,payload FROM lff_tracking_diagnostics WHERE '+where+' AND row_id>? AND row_id<=? ORDER BY row_id ASC LIMIT 201',[...params,scope.after,snapshot]);
  const page = rows.slice(0,200);
  // Invalid stored diagnostics are an unavailable response, never silently complete coverage.
  const samples = page.map(row => diagnosticSampleSchema.parse(typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload));
  await connection.commit();
  return { samples, snapshot, total, nextCursor: rows.length>200 ? Number(page.at(-1)!.row_id) : null, retentionDays: 30 as const };
  } catch (error) { await connection.rollback().catch(()=>undefined);throw error; }
  finally { connection.release(); }
}
