import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { attendanceTimeReviewWarning, systemAttendanceReviewLabel } from '../lib/attendance-review';
import { closeAttendanceAtShiftCutoff } from '../server/services/shift-cutoff';
import type { AttendanceRecord } from '../lib/types';

const active = { id: 'in', userId: 'legacy-owner', userName: 'Test', companyId: 'office', type: 'checkin', timestamp: '2026-12-02T03:30:00Z' } as AttendanceRecord;
const shift = { userId: '51', companyId: 'office', active: true } as any;

test('cutoff refuses stale shifts, future cutoffs, changed workspace, policy-off and malformed attendance', async () => {
  for (const mode of ['future','stale','workspace','disabled','malformed','after-cutoff','inactive']) {
    const inserts: AttendanceRecord[] = [];
    const row = { ...active, ...(mode === 'workspace' ? { companyId: 'second' } : {}),
      ...(mode === 'malformed' ? { timestamp: 'invalid' } : {}), ...(mode === 'after-cutoff' ? { timestamp: '2026-12-02T19:30:00Z' } : {}) };
    const result = await closeAttendanceAtShiftCutoff({
      withLock: async (_id, work) => work(), enabled: async () => mode !== 'disabled',
      findActive: async () => row, insert: async record => { inserts.push(record); }, broadcast: () => {}, now: () => new Date('2026-12-02T18:30:00Z'),
    }, { ...shift, active: mode !== 'inactive' }, '2026-12-02', new Date(mode === 'future' ? '2026-12-02T20:30:00Z' : '2026-12-02T14:30:00Z'), mode === 'stale' ? 'previous' : 'in');
    assert.equal(result,null,mode); assert.equal(inserts.length,0);
  }
});

test('cutoff preserves historical owner and records cutoff versus server time; failure publishes no success', async () => {
  const broadcasts: AttendanceRecord[] = [];
  let fail = true;
  const deps = { withLock: async <T>(_id: string, work: () => Promise<T>) => work(), enabled: async () => true,
    findActive: async () => active, insert: async () => { if (fail) throw Error('database offline'); }, broadcast: (record: AttendanceRecord) => { broadcasts.push(record); },
    now: () => new Date('2026-12-02T18:30:00Z') };
  await assert.rejects(closeAttendanceAtShiftCutoff(deps,shift,'2026-12-02',new Date('2026-12-02T14:30:00Z'),'in'),/offline/);
  assert.equal(broadcasts.length,0); fail = false;
  const record = await closeAttendanceAtShiftCutoff(deps,shift,'2026-12-02',new Date('2026-12-02T14:30:00Z'),'in'); assert(record);
  assert.equal(record.userId,'legacy-owner'); assert.equal(record.approvalStatus,'pending'); assert.equal(record.requiresReview,true);
  assert.equal(record.timestamp,'2026-12-02T14:30:00.000Z'); assert.equal(record.timestampServer,'2026-12-02T18:30:00.000Z');
});

test('pending and rejected system closes cannot appear as confirmed worked time or as approved reviews', () => {
  for (const actionSource of ['shift_cutoff','workspace_change','account_deactivation'] as const) {
    const closed = { ...active, type: 'checkout' as const, actionSource, requiresReview: true, approvalStatus: 'pending' as const };
    assert.equal(attendanceTimeReviewWarning([active,closed]),'Needs HR review');
    assert.equal(attendanceTimeReviewWarning([{ ...closed,approvalStatus:'rejected' }]),'Review rejected');
    assert.equal(systemAttendanceReviewLabel('rejected'),'HR rejected');
    assert.equal(attendanceTimeReviewWarning([{ ...closed,approvalStatus:'approved',requiresReview:false }]),null);
    assert.equal(attendanceTimeReviewWarning([{ ...closed,approvalStatus:'approved' }]),'Needs HR review');
  }
  assert.equal(attendanceTimeReviewWarning([{ ...active,type:'checkout',actionSource:'user' }]),null);
});

test('cutoff broadcasts only after the schedule transaction commits', async () => {
  let committed = false, broadcasts = 0, failCommit = true;
  const deps = { withLock: async <T>(_id: string, work: () => Promise<T>) => work(), enabled: async () => true,
    findActive: async () => active, insert: async () => {},
    broadcast: () => { assert.equal(committed,true); broadcasts++; },
    now: () => new Date('2026-12-02T18:30:00Z'),
    withCurrentSchedule: async <T>(work: () => Promise<T>) => {
      const result = await work();
      if (failCommit) throw Error('commit failed');
      committed = true; return result;
    } };
  await assert.rejects(closeAttendanceAtShiftCutoff(deps,shift,'2026-12-02',new Date('2026-12-02T14:30:00Z'),'in'),/commit failed/);
  assert.equal(broadcasts,0); failCommit = false;
  await closeAttendanceAtShiftCutoff(deps,shift,'2026-12-02',new Date('2026-12-02T14:30:00Z'),'in');
  assert.equal(broadcasts,1);
});

test('external payroll sync boundary refuses unreviewed and rejected system closes before any request or log mutation', async () => {
  let requests = 0, logs = 0;
  const module = { exports: {} as any };
  runInNewContext(transformSync(readFileSync('server/services/dolibarr-sync.ts','utf8'),{ loader:'ts',format:'cjs' }).code, {
    module,exports:module.exports,Date,Error,process:{ env:{} },
    require: (name: string) => name === 'crypto' ? { randomUUID: () => 'fixture' } : { storage: { addDolibarrSyncLog: async () => { logs++; } } },
    fetch: async () => { requests++; return { ok:true }; },setTimeout,
  });
  for (const actionSource of ['shift_cutoff','workspace_change','account_deactivation']) for (const approvalStatus of ['pending','rejected',undefined]) {
    await assert.rejects(module.exports.syncAttendanceWithDolibarr({ ...active,type:'checkout',actionSource,approvalStatus,requiresReview:true }),/HR approval/);
  }
  assert.equal(requests,0); assert.equal(logs,0);
  await module.exports.syncAttendanceWithDolibarr({ ...active,type:'checkout',actionSource:'shift_cutoff',approvalStatus:'approved',requiresReview:false },{ endpoint:'https://fixture.invalid',apiKey:'fixture-only' });
  assert.equal(requests,1); assert.equal(logs,1);
});
