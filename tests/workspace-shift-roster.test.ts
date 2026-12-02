import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveWorkspaceShiftRoster } from '../server/services/workspace-shift-roster';
import { normalizeWorkspaceShift } from '../server/services/attendance-shifts';
const companies = [
  { id: 'old', attendanceShift: normalizeWorkspaceShift({ active: true, startTime: '20:00', endTime: '06:00' }) },
  { id: 'new', attendanceShift: normalizeWorkspaceShift({ active: true, startTime: '09:00', endTime: '18:00' }) },
];
test('open overnight shift retains original workspace after reassignment and identity alias changes', () => {
  const shifts = resolveWorkspaceShiftRoster(companies, [{ id: '51', companyId: 'new', name: 'Worker' }],
    [{ user_id: 'dolibarr_51', company_id: 'old' }]);
  assert.equal(shifts.length, 1);
  assert.equal(shifts[0].companyId, 'old');
  assert.equal(shifts[0].startTime, '20:00');
  assert.equal(shifts[0].userId, 'dolibarr_51');
  assert.equal(resolveWorkspaceShiftRoster(companies, [{ id: '51', companyId: 'new' }], [])[0].companyId, 'new');
});
test('active attendance survives missing roster; duplicate memberships do not generate duplicate shifts', () => {
  assert.equal(resolveWorkspaceShiftRoster(companies, [], [{ user_id: '51', company_id: 'old' }]).length, 1);
  assert.equal(resolveWorkspaceShiftRoster(companies, [{ id: '51', companyId: 'old' }, { id: 'dolibarr_51', companyId: 'new' }], []).length, 1);
  assert.deepEqual(resolveWorkspaceShiftRoster(companies, [{ id: '51' }], []), []);
  assert.deepEqual(resolveWorkspaceShiftRoster(companies, [], [{ user_id: '51', company_id: 'missing' }]), []);
});
