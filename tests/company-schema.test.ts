import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureCompanyColumns } from '../server/services/company-schema';

test('company migration adds only missing columns and accepts duplicate-column races', async () => {
  const alters: string[] = [];
  await ensureCompanyColumns({ query: async (_sql: string, params: string[]) => [params[1] === 'attendance_shift_json' ? [{ exists: 1 }] : []],
    execute: async (sql: string) => { alters.push(sql); throw Object.assign(Error('created by other server'), { code: 'ER_DUP_FIELDNAME' }); } } as any);
  assert.equal(alters.length, 1); assert.match(alters[0], /ADD COLUMN weekend_days/);
  assert.doesNotMatch(alters[0], /IF NOT EXISTS|DROP|UPDATE/);
});
test('company migration does not hide schema permission/connection failures', async () => {
  await assert.rejects(ensureCompanyColumns({ query: async () => [[]], execute: async () => { throw Error('permission denied'); } } as any), /permission denied/);
});
