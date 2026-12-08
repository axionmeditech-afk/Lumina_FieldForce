import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnosticFixture as sample, diagnosticSqlite, loadDiagnosticModule } from './helpers/diagnostics-fixture';
import * as schema from '../lib/field-tracking/diagnostic-history';
import { loadDiagnosticHistory } from '../lib/field-tracking/admin/diagnostic-loader';
import * as archive from '../lib/field-tracking/tracking/capture-archive';
import * as uploads from '../lib/field-tracking/tracking/upload-diagnostics';
import { readCaptureDiagnostics, recordCaptureDiagnostic } from '../lib/field-tracking/tracking/capture-diagnostics';
import { FieldRequestError } from '../lib/field-tracking/request-error';
import { readFileSync } from 'node:fs';
import { DIAGNOSTIC_SCHEMA_SQL } from '../server/services/tracking-diagnostics';

const scope = { companyId: 'office', employeeId: '51', date: '2026-12-03' };
test('reviewable additive SQL migration matches the runtime table definition', () => {
  const normalize = (sql:string) => sql.replace(/^--.*$/gm,'').replace(/\s+/g,' ').trim().replace(/;$/,'');
  assert.equal(normalize(readFileSync('server/sql/2026-12-03-tracking-diagnostics.sql','utf8')), normalize(DIAGNOSTIC_SCHEMA_SQL));
});
test('first usable fix remains unknown for upgraded counters and rejection timing uses receipt rather than stale fix time', () => {
  const input = { callbackAt: Date.parse(sample().observedAt), fixAt: Date.parse(sample().sessionStartedAt), accuracy: 8,
    rejectionReason: null, outcome: 'stored' as const };
  assert.equal(recordCaptureDiagnostic(readCaptureDiagnostics(null, 'session'), input).firstAcceptedAt, sample().sessionStartedAt);
  assert.equal(recordCaptureDiagnostic({ ...readCaptureDiagnostics(null, 'session'), accepted: 5 }, input).firstAcceptedAt, null);
  assert.equal(recordCaptureDiagnostic(readCaptureDiagnostics(null, 'session'), { ...input, rejectionReason: 'out_of_order_timestamp' }).lastRejectedAt, sample().observedAt);
});
test('historical explanations separate missing observations, local pending, upload failure and acknowledgement without asserting map loss', () => {
  const gap = { from: '2026-12-03T05:00:00Z', to: '2026-12-03T05:30:00Z', minutes: 30, sessionId: 'session' };
  const history = { samples: [sample()], available: true, complete: true, retentionDays: 30 };
  assert.match(schema.explainHistoricalGap(gap, history).join(' '), /C: Saved/);
  assert.doesNotMatch(schema.explainHistoricalGap(gap, history).join(' '), /A:|B:|D:/);
  assert.match(schema.explainHistoricalGap({ ...gap, sessionId: 'another' }, history).join(' '), /No device observation/);
  const capture = { deliveries: 2, fixes: 3, accepted: 1, stored: 1, rejected: 1, storageFailures: 0, lastCallbackAt: gap.from,
    lastAcceptedAt: '2026-12-03T05:00:20Z', firstAcceptedAt: '2026-12-03T05:00:20Z', lastRejectedAt: '2026-12-03T05:05:00Z', rejection: 'weak_accuracy' as const, accuracy: 150 };
  const item = sample({ capture, upload: { attempts: 2, failures: 1, lastAttemptAt: gap.from, lastFailureAt: gap.from,
    lastAcknowledgedAt: gap.from, lastOutcome: 'acknowledged', failureCode: 'upload_failed' }, localRetentionDropped: 1 });
  const text = schema.explainHistoricalGap(gap, { ...history, samples: [item] }).join(' ');
  for (const label of ['A:', 'B:', 'C:', 'D:', 'E check:', 'partial']) assert.ok(text.includes(label));
  assert.match(text, /alone does not prove/); assert.equal(schema.firstFixLatency(item), 20);
  assert.equal(schema.firstFixLatency(sample()), null);
  assert.equal(schema.diagnosticSampleSchema.safeParse({ ...sample(), latitude: 23 }).success, false);
  assert.equal(schema.diagnosticSampleSchema.safeParse(sample({ capture: { ...capture, rejection: 'token=secret' as any } })).success, false);
});

test('SQLite observations are immutable, throttled, owner scoped and survive completion; optional retention never touches route sessions', async () => {
  const h = await diagnosticSqlite();
  try {
    assert.equal(await h.outbox.insertDiagnosticSample(sample()), true);
    assert.equal(await h.outbox.insertDiagnosticSample(sample({ id: 'second' })), false);
    assert.equal(await h.outbox.insertDiagnosticSample(sample({ employeeId: 'other' }), true), false);
    assert.equal(await h.outbox.insertDiagnosticSample(sample({ pendingPoints: 80 }), true), false);
    assert.equal((await h.outbox.getPendingDiagnosticSamples(['old-app']))[0].pendingPoints, 3);
    assert.equal((await h.outbox.getPendingDiagnosticSamples(['other'])).length, 0);
    await assert.rejects(h.outbox.getPendingDiagnosticSamples([]), /owner_required/);
    assert.equal(await h.outbox.isDiagnosticSampleDue('session', Date.parse(sample().observedAt)+1000), false);
    await h.db.completeActiveSession('2026-12-03T06:00:00Z', 'old-app');
    assert.equal(await h.outbox.insertDiagnosticSample(sample({ id: 'closed' }), true), true);
    assert.equal(await h.outbox.insertDiagnosticSample(sample({ id: 'not-active' })), false);
    await h.outbox.acknowledgeDiagnosticSamples(['observation'], '2026-12-03T06:00:00Z');
    assert.equal((await h.outbox.getPendingDiagnosticSamples(['old-app'])).length, 1);
    for (let i = 0; i < 4097; i++) await h.outbox.insertDiagnosticSample(sample({ id: 'cap-'+i }), true);
    assert.equal(h.sqlite.prepare('SELECT COUNT(*) n FROM tracking_diagnostic_samples').get()!.n, 4096);
    assert.equal(h.sqlite.prepare('SELECT COUNT(*) n FROM tracking_sessions').get()!.n, 1);
    assert.equal(JSON.parse(h.sqlite.prepare("SELECT payload FROM tracking_diagnostic_samples WHERE id='cap-4096'").get()!.payload as string).localRetentionDropped, 3);
    h.sqlite.prepare("UPDATE tracking_diagnostic_samples SET payload='broken' WHERE id='cap-1'").run();
    await h.outbox.getPendingDiagnosticSamples(['old-app']);
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) n FROM tracking_diagnostic_samples WHERE payload='broken'").get()!.n, 0);
  } finally { h.sqlite.close(); }
});

test('admin loader validates snapshot, scope, page completeness, stale selections and unsupported servers', async () => {
  const page = { samples: [sample()], snapshot: 2, total: 2, nextCursor: 1, retentionDays: 30 };
  const queries: string[] = [];
  const result = await loadDiagnosticHistory(scope, async query => { queries.push(query); return queries.length === 1 ? page : { ...page, samples: [sample({ id: 'second' })], nextCursor: null }; }, () => true);
  assert.equal(result.samples.length, 2); assert.match(queries[1], /snapshot=2&total=2/);
  for (const invalid of [{ ...page, nextCursor: 0 }, { ...page, nextCursor: null }, { ...page, samples: [sample({ companyId: 'wrong' })] }]) {
    await assert.rejects(loadDiagnosticHistory(scope, async () => invalid, () => true));
  }
  let current = true;
  await assert.rejects(loadDiagnosticHistory(scope, async () => { current = false; return page; }, () => current), /selection changed/);
  const unsupported = await loadDiagnosticHistory(scope, async () => { throw { status: 404 }; }, () => true);
  assert.equal(unsupported.available, false); assert.equal(unsupported.complete, false);
});

test('diagnostic paging bounds pathological days and reports partial coverage', async () => {
  let calls = 0;
  const history = await loadDiagnosticHistory(scope, async () => {
    calls++; return { samples: [sample({ id: 'page-'+calls })], snapshot: 100, total: 100, nextCursor: calls, retentionDays: 30 };
  }, () => true);
  assert.equal(calls,32); assert.equal(history.complete,false); assert.equal(history.samples.length,32);
});

test('recorder samples permissions only when due, rejects stale owners and uses archived capture after checkout', async () => {
  const h = await diagnosticSqlite(); let user = 'old-app', nativeCalls = 0;
  try {
    const native = async () => { nativeCalls++; throw Error('unsupported'); };
    const recorder = loadDiagnosticModule('lib/field-tracking/tracking/diagnostic-recorder.ts', {
      'expo-location': { getForegroundPermissionsAsync: native, getBackgroundPermissionsAsync: native, hasServicesEnabledAsync: native, hasStartedLocationUpdatesAsync: native },
      '@/lib/storage': { getCurrentUser: async () => ({ id: user }) }, '../config': { fieldTrackingConfig: { locationTaskName: 'fixture' } },
      '../api': { getMyTrackingIdentity: async () => ({ aliases: ['51','old-app'] }) },
      '../diagnostic-history': schema, './database': h.db, './capture-archive': archive, './upload-diagnostics': uploads, './diagnostic-database': h.outbox,
    });
    await h.db.setState('capture_diagnostics', JSON.stringify(readCaptureDiagnostics(null, 'other')));
    await recorder.recordDiagnosticObservation('session');
    let pending = await h.outbox.getPendingDiagnosticSamples(['old-app']);
    assert.equal(pending[0].capture, null); assert.equal(pending[0].environment.foreground, 'unknown'); assert.equal(nativeCalls, 4);
    await recorder.recordDiagnosticObservation('session'); assert.equal(nativeCalls, 4);
    user = 'another'; await recorder.recordDiagnosticObservation('session', true); assert.equal(nativeCalls, 4);
    user = '51'; await h.db.setState('capture_diagnostics', JSON.stringify({ ...readCaptureDiagnostics(null, 'session'), accepted: 9 }));
    await h.db.completeActiveSession(new Date().toISOString(), 'old-app');
    await recorder.recordDiagnosticObservation('session', true);
    pending = await h.outbox.getPendingDiagnosticSamples(['old-app']);
    assert.equal(pending.at(-1).capture.accepted, 9); assert.equal(pending.at(-1).employeeId,'old-app'); assert.equal(nativeCalls, 4);
  } finally { h.sqlite.close(); }
});

test('independent diagnostic delivery retains failed/invalid acknowledgements, verifies aliases and retries idempotently', async () => {
  const h = await diagnosticSqlite(); let user: string | null = '51', fail = true, invalid = false, calls = 0, proofs = 0;
  try {
    await h.outbox.insertDiagnosticSample(sample());
    const sync = loadDiagnosticModule('lib/field-tracking/tracking/diagnostic-sync.ts', {
      '@/lib/storage': { getCurrentUser: async () => user ? { id: user } : null },
      '../request-error': { FieldRequestError }, './diagnostic-database': h.outbox,
      '../api': { getMyTrackingIdentity: async () => { proofs++; return { aliases: ['51', 'old-app'] }; }, uploadDiagnosticSamples: async (samples: any[]) => {
        calls++; if (fail) throw Error('offline'); return { acknowledged: invalid ? ['unrelated'] : samples.map(s => s.id), receivedAt: new Date().toISOString() };
      } },
    });
    user = null; await sync.syncFieldDiagnosticOutbox(true); assert.equal(calls, 0);
    user = '51'; await sync.syncFieldDiagnosticOutbox(true); assert.equal(calls, 1);
    fail = false; invalid = true; await sync.syncFieldDiagnosticOutbox(true); assert.equal((await h.outbox.getPendingDiagnosticSamples(['old-app'])).length, 1);
    invalid = false; await Promise.all([sync.syncFieldDiagnosticOutbox(true), sync.syncFieldDiagnosticOutbox(true)]);
    assert.equal((await h.outbox.getPendingDiagnosticSamples(['old-app'])).length, 0); assert.equal(calls, 3);
    const before = proofs; await sync.syncFieldDiagnosticOutbox(true); assert.equal(proofs, before);
  } finally { h.sqlite.close(); }
});

test('metadata delivery never uploads another account after an identity lookup switches the session', async () => {
  let user = '51', read = false, sent = false;
  const sync = loadDiagnosticModule('lib/field-tracking/tracking/diagnostic-sync.ts', {
    '@/lib/storage': { getCurrentUser: async () => ({ id: user }) }, '../request-error': { FieldRequestError },
    './diagnostic-database': { getDiagnosticOwners: async () => ['old-app'], getPendingDiagnosticSamples: async () => { read = true; return [sample()]; } },
    '../api': { getMyTrackingIdentity: async () => { user = '52'; return { aliases: ['51','old-app'] }; }, uploadDiagnosticSamples: async () => { sent = true; } },
  });
  await sync.syncFieldDiagnosticOutbox(true); assert.equal(read, false); assert.equal(sent, false);
});

test('unsupported diagnostic endpoint backs off without dropping pending history or rejecting callers', async () => {
  let sent = 0, acknowledged = 0;
  const sync = loadDiagnosticModule('lib/field-tracking/tracking/diagnostic-sync.ts', {
    '@/lib/storage': { getCurrentUser: async () => ({ id: 'old-app' }) }, '../request-error': { FieldRequestError },
    './diagnostic-database': { getDiagnosticOwners: async () => ['old-app'], getPendingDiagnosticSamples: async () => [sample()], acknowledgeDiagnosticSamples: async () => { acknowledged++; } },
    '../api': { uploadDiagnosticSamples: async () => { sent++; throw new FieldRequestError('not supported',404); } },
  });
  await sync.syncFieldDiagnosticOutbox(); await sync.syncFieldDiagnosticOutbox(); assert.equal(sent,1); assert.equal(acknowledged,0);
});
