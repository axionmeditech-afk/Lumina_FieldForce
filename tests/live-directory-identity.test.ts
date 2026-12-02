import assert from 'node:assert/strict';
import test from 'node:test';
import { projectLiveDirectory } from '../server/services/live-directory-identity';
import { indexIdentityEvidence } from '../server/services/identity-recovery';

const resolve = indexIdentityEvidence({ canonical: [{ rowid: 51, email: 'worker@example.test' }, { rowid: 52, email: 'other@example.test' }],
  users: [{ id: 'old-app', email: 'worker@example.test' }], requests: [{ id: 'req', email: 'worker@example.test' }] });
const event = (employee_id: string, attendance_type: string, company_id = 'office') => ({ employee_id, attendance_type, company_id });
test('cross-identity checkout closes the same live presence without rewriting source rows', () => {
  const rows = [event('old-app', 'checkin'), event('51', 'checkout'), event('52', 'checkin')];
  const projected = projectLiveDirectory(rows, [], resolve);
  assert.deepEqual(projected.checkedInRows.map((row) => row.employee_id), ['52']);
  assert.equal(rows[0].employee_id, 'old-app');
});
test('request/numeric aliases share latest session while workspaces and unrelated users stay isolated', () => {
  const rows = [event('access_req', 'checkin'), event('51', 'checkin', 'second'), event('52', 'checkin')];
  const old = { employee_id: 'old-app', company_id: 'office', session_id: 'old', started_at: '2026-12-01T01:00:00Z', updated_at: '2026-12-01T09:00:00Z' };
  const latest = { ...old, employee_id: '51', session_id: 'latest', started_at: '2026-12-01T03:00:00Z', updated_at: '2026-12-01T04:00:00Z' };
  for (const sessions of [[old, latest], [latest, old]]) {
    const result = projectLiveDirectory(rows, sessions, resolve);
    assert.equal(result.checkedInRows[0].employee_id, '51');
    assert.equal(result.sessionFor(result.checkedInRows[0]).session_id, 'latest');
    assert.equal(result.sessionFor(result.checkedInRows[1]), undefined);
    assert.equal(result.sessionFor(result.checkedInRows[2]), undefined);
  }
});
test('ambiguous identity refuses projection instead of silently merging different employees', () => {
  const ambiguous = indexIdentityEvidence({ canonical: [{ rowid: 51, email: 'duplicate@example.test' }, { rowid: 52, email: 'duplicate@example.test' }], users: [{ id: 'unreviewed', email: 'duplicate@example.test' }], requests: [] });
  const isolated = projectLiveDirectory([event('51', 'checkin'), event('52', 'checkin')], [], ambiguous);
  assert.deepEqual(isolated.checkedInRows.map(row => row.employee_id), ['51', '52']);
  assert.throws(() => projectLiveDirectory([event('unreviewed', 'checkin')], [], ambiguous), /Ambiguous/);
});
test('roster-sized projection resolves each verified identity once', () => {
  let calls = 0;
  const rows = Array.from({ length: 3000 }, (_, i) => event(['51', 'old-app', 'access_req'][i % 3], 'checkin'));
  const result = projectLiveDirectory(rows, [], (id) => { calls++; return resolve(id); });
  assert.equal(result.checkedInRows.length, 1); assert.equal(calls, 1);
});
