import assert from 'node:assert/strict';
import test from 'node:test';
import { migrateAccountPolicies, verifyMigrationDecision } from '../server/services/account-policy-migration';
function harness(fail = false) {
  const rows = new Map<string, string | number>([['lff_tracking_policy:access_req', 0], ['lff_auto_checkout_policy:access_req', 0],
    ['lff_user_workspace_access:access_req', '["office"]']]);
  let draft = new Map(rows); let commits = 0; let rollbacks = 0; let released = false;
  const conn = {
    beginTransaction: async () => { draft = new Map(rows); },
    query: async (sql: string, params: string[]) => {
      if (sql.includes('FOR UPDATE')) {
        const table = /FROM (\w+)/.exec(sql)![1];
        return [params.flatMap((id) => draft.has(table + ':' + id) ? [{ user_id: id, enabled: draft.get(table + ':' + id), company_ids_json: draft.get(table + ':' + id), updated_at: new Date('2026-12-01') }] : [])];
      }
      if (sql.includes('nmy5_user')) return [[{ rowid: 51, email: 'worker@example.com' }]];
      if (sql.includes('lff_users')) return [[{ id: 'app-old', email: 'worker@example.com' }]];
      if (sql.includes('lff_access_requests')) return [[{ id: 'req', email: 'worker@example.com' }]];
      const table = /FROM (\w+)/.exec(sql)![1];
      return [params.flatMap((id) => draft.has(table + ':' + id) ? [{ user_id: id }] : [])];
    },
    execute: async (sql: string, params: string[]) => {
      const table = /INSERT INTO (\w+)/.exec(sql)![1];
      assert.match(sql, /ON DUPLICATE KEY UPDATE user_id=/);
      if (fail && table === 'lff_auto_checkout_policy') throw new Error('write failed');
      const target = table + ':' + params[0];
      if (!draft.has(target)) for (const id of params.slice(1)) {
        if (draft.has(table + ':' + id)) { draft.set(target, draft.get(table + ':' + id)!); break; }
      }
      return [{ affectedRows: 1 }];
    },
    commit: async () => { commits++; rows.clear(); for (const pair of draft) rows.set(...pair); },
    rollback: async () => { rollbacks++; },
    release: () => { released = true; },
  };
  return { rows, pool: { execute: async () => [{}], getConnection: async () => conn } as any,
    counts: () => ({ commits, rollbacks, released }) };
}
test('identity transition copies disabled policies/workspace access and preserves canonical decisions on retry', async () => {
  const h = harness();
  await migrateAccountPolicies(h.pool, '51', 'Worker@Example.com', 'app-old');
  assert.equal(h.rows.get('lff_tracking_policy:51'), 0);
  assert.equal(h.rows.get('lff_auto_checkout_policy:51'), 0);
  assert.equal(h.rows.get('lff_user_workspace_access:51'), '["office"]');
  assert.equal(h.rows.get('lff_tracking_policy:access_req'), 0);
  h.rows.set('lff_tracking_policy:51', 1);
  await migrateAccountPolicies(h.pool, '51', 'worker@example.com', 'app-old');
  assert.equal(h.rows.get('lff_tracking_policy:51'), 1);
});
test('partial policy migration rolls back and releases connection', async () => {
  const h = harness(true);
  await assert.rejects(migrateAccountPolicies(h.pool, '51', 'worker@example.com', 'app-old'), /write failed/);
  assert.equal(h.rows.has('lff_tracking_policy:51'), false);
  assert.deepEqual(h.counts(), { commits: 0, rollbacks: 1, released: true });
});

test('tied and undated conflicting decisions require review instead of arbitrary migration', () => {
  const rows = [{ user_id: 'old', enabled: 0, updated_at: '2026-12-01' }, { user_id: 'access_req', enabled: 1, updated_at: '2026-12-01' }];
  assert.throws(() => verifyMigrationDecision(rows, '51', 'enabled'), /conflict/);
  assert.throws(() => verifyMigrationDecision(rows.map((row) => ({ ...row, updated_at: null })), '51', 'enabled'), /conflict/);
  assert.doesNotThrow(() => verifyMigrationDecision([...rows, { user_id: '51', enabled: 1, updated_at: '2026-11-30' }], '51', 'enabled'));
  assert.doesNotThrow(() => verifyMigrationDecision([{ ...rows[0], updated_at: '2026-11-30' }, rows[1]], '51', 'enabled'));
  assert.doesNotThrow(() => verifyMigrationDecision([{ user_id: 'old', company_ids_json: '[ "office" ]' }, { user_id: 'req', company_ids_json: '["office"]' }], '51', 'company_ids_json'));
});

test('unverified previous owner cannot donate policy rows to a new account', async () => {
  const h = harness(); h.rows.set('lff_tracking_policy:unrelated', 1);
  await assert.rejects(migrateAccountPolicies(h.pool, '51', 'worker@example.com', 'unrelated'), /ownership cannot be verified/);
  assert.equal(h.rows.has('lff_tracking_policy:51'), false);
});
