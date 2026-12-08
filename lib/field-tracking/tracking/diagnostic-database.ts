import { diagnosticSampleSchema, type DiagnosticSample } from '../diagnostic-history';
import { getDatabase } from './database';

export async function isDiagnosticSampleDue(sessionId: string, now = Date.now()): Promise<boolean> {
  const db = await getDatabase();
  const latest = await db.getFirstAsync<{ observed_at: string }>('SELECT observed_at FROM tracking_diagnostic_samples WHERE session_id=? ORDER BY rowid DESC LIMIT 1', sessionId);
  const elapsed = latest ? now - Date.parse(latest.observed_at) : Infinity;
  return !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 300000;
}

/** Optional, bounded telemetry. Route/attendance queues are never evicted here. */
export async function insertDiagnosticSample(input: DiagnosticSample, force = false): Promise<boolean> {
  const sample = diagnosticSampleSchema.parse(input), db = await getDatabase();
  let inserted = false;
  await db.withExclusiveTransactionAsync(async txn => {
    if (!await txn.getFirstAsync("SELECT id FROM tracking_sessions WHERE id=? AND employee_id=? AND company_id=?" + (force ? '' : " AND status='active'"), sample.sessionId, sample.employeeId, sample.companyId)) return;
    const latest = await txn.getFirstAsync<{ observed_at: string }>('SELECT observed_at FROM tracking_diagnostic_samples WHERE session_id=? ORDER BY rowid DESC LIMIT 1', sample.sessionId);
    const elapsed = latest ? Date.parse(sample.observedAt) - Date.parse(latest.observed_at) : Infinity;
    if (!force && elapsed >= 0 && elapsed < 300000) return;
    if (await txn.getFirstAsync('SELECT id FROM tracking_diagnostic_samples WHERE id=?', sample.id)) return;
    const rows = await txn.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM tracking_diagnostic_samples');
    const excess = Math.max(0, Number(rows?.n ?? 0) + 1 - 4096);
    const previous = await txn.getFirstAsync<{ value: string }>("SELECT value FROM app_state WHERE key='diagnostic_history_evicted'");
    const dropped = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Number(previous?.value) || 0) + excess);
    await txn.runAsync('INSERT INTO tracking_diagnostic_samples(id,session_id,employee_id,company_id,observed_at,payload) VALUES (?,?,?,?,?,?)',
      sample.id, sample.sessionId, sample.employeeId, sample.companyId, sample.observedAt, JSON.stringify({ ...sample, localRetentionDropped: dropped }));
    if (excess) {
      await txn.runAsync('DELETE FROM tracking_diagnostic_samples WHERE id IN (SELECT id FROM tracking_diagnostic_samples ORDER BY rowid ASC LIMIT ?)', excess);
      await txn.runAsync("INSERT INTO app_state(key,value,updated_at) VALUES ('diagnostic_history_evicted',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", String(dropped), sample.observedAt);
    }
    inserted = true;
  });
  return inserted;
}

export async function getDiagnosticOwners(): Promise<string[]> {
  const db = await getDatabase();
  return (await db.getAllAsync<{ employee_id: string }>('SELECT DISTINCT employee_id FROM tracking_diagnostic_samples WHERE synced_at IS NULL')).map(row => row.employee_id);
}
export async function getPendingDiagnosticSamples(owners: string[]): Promise<DiagnosticSample[]> {
  if (!owners.length || owners.some(owner => !owner)) throw Error('diagnostic_owner_required');
  const db = await getDatabase();
  const rows = await db.getAllAsync<{ id: string; session_id: string; employee_id: string; company_id: string; payload: string }>(`SELECT id,session_id,employee_id,company_id,payload FROM tracking_diagnostic_samples WHERE synced_at IS NULL AND employee_id IN (${owners.map(() => '?').join(',')}) ORDER BY rowid ASC LIMIT 24`, ...owners);
  const samples: DiagnosticSample[] = [];
  for (const row of rows) {
    try { const sample = diagnosticSampleSchema.parse(JSON.parse(row.payload));
      if (sample.id !== row.id || sample.sessionId !== row.session_id || sample.companyId !== row.company_id
        || sample.employeeId !== row.employee_id || !owners.includes(sample.employeeId)) throw Error('invalid_owner');
      samples.push(sample);
    } catch {
      // Quarantine corrupt OPTIONAL metadata; never acknowledge it or touch route points.
      // Subsequent observations explicitly disclose the lost diagnostic coverage.
      await db.withExclusiveTransactionAsync(async txn => {
        await txn.runAsync('DELETE FROM tracking_diagnostic_samples WHERE id=? AND payload=? AND synced_at IS NULL', row.id, row.payload);
        await txn.runAsync("INSERT INTO app_state(key,value,updated_at) VALUES ('diagnostic_history_evicted','1',?) ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1,updated_at=excluded.updated_at", new Date().toISOString());
      });
    }
  }
  return samples;
}
export async function acknowledgeDiagnosticSamples(ids: string[], at: string): Promise<void> {
  if (!ids.length) return;
  const db = await getDatabase();
  await db.runAsync(`UPDATE tracking_diagnostic_samples SET synced_at=? WHERE id IN (${ids.map(() => '?').join(',')}) AND synced_at IS NULL`, at, ...ids);
}
