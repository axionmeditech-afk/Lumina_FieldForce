import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequestGate } from '../lib/field-tracking/admin/request-gate';

test('late old-workspace success, error and finalizer cannot publish or release the new request', async () => {
  const gate = createRequestGate();
  const previous = gate.begin()!;
  let release!: () => void;
  const slowRoster = new Promise<void>((resolve) => { release = resolve; });
  const published: string[] = [];
  const oldRequest = slowRoster.then(() => {
    if (gate.isCurrent(previous)) published.push('old workspace');
    return gate.finish(previous);
  });
  gate.invalidate();
  const current = gate.begin()!;
  release();
  assert.equal(await oldRequest, false);
  assert.deepEqual(published, []);
  assert.equal(gate.isCurrent(current), true);
});

test('employee/date changes can fetch immediately and obsolete errors cannot overwrite the new selection', () => {
  const gate = createRequestGate();
  const employeeA = gate.begin()!;
  gate.invalidate();
  const employeeB = gate.begin()!;
  assert(employeeB);
  assert.equal(gate.isCurrent(employeeA), false);
  assert.equal(gate.isCurrent(employeeB), true);
  gate.invalidate();
  const yesterday = gate.begin()!;
  assert.equal(gate.isCurrent(employeeB), false);
  assert.equal(gate.isCurrent(yesterday), true);
});

test('polls coalesce and repeated forced refreshes queue one retry for their owner only', () => {
  const gate = createRequestGate();
  const first = gate.begin()!;
  assert.equal(gate.begin(), null);
  assert.equal(gate.begin(true), null);
  assert.equal(gate.begin(true), null);
  assert.equal(gate.finish(first), true);
  const second = gate.begin()!;
  assert.equal(gate.finish(first), false);
  assert.equal(gate.finish(second), false);
  assert.equal(gate.isCurrent(second), false);
});
