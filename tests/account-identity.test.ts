import assert from 'node:assert/strict';
import test from 'node:test';
import { selectAccountIdentity } from '../server/services/account-identity';
test('shared login/email prefix cannot select another domain account', () => {
  const other = { rowid: 10, email: 'alex@other.example', login: 'alex' };
  assert.equal(selectAccountIdentity([other], { email: 'alex@work.example', login: 'alex' }), null);
  const own = { rowid: 11, email: 'alex@work.example', login: 'alex_work' };
  assert.equal(selectAccountIdentity([other, own], { email: ' ALEX@WORK.EXAMPLE ', login: 'alex' }), own);
});
test('stale numeric ID cannot override conflicting email and duplicate identities fail closed', () => {
  const row = { rowid: 10, email: 'a@example.com', login: 'a' };
  assert.throws(() => selectAccountIdentity([row], { directId: '10', email: 'b@example.com' }), /no longer match/);
  assert.throws(() => selectAccountIdentity([row, { ...row, rowid: 11 }], { email: 'a@example.com' }), /Multiple accounts/);
  assert.equal(selectAccountIdentity([row], { directId: '10' }), row);
  assert.equal(selectAccountIdentity([row], { login: 'a' }), row);
});
