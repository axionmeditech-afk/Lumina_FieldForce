import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { FieldRequestError, restorationFailure } from '../lib/field-tracking/request-error';

function apiHarness(statuses: (number | 'stall' | 'body_stall' | 'malformed' | { body: unknown })[], token: string | null = 'fixture-only', fakeTimers = false) {
  let requests = 0;
  let elapsed = 0;
  const deadlines: number[] = [], signals: AbortSignal[] = [];
  class Clock extends Date { static now() { return elapsed; } }
  const module = { exports: {} as any };
  runInNewContext(transformSync(readFileSync('lib/field-tracking/api.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Error, Date: fakeTimers ? Clock : Date, Promise, AbortController, URLSearchParams,
    setTimeout: fakeTimers ? (work: () => void, ms: number) => { deadlines.push(ms); return setImmediate(() => { elapsed += ms; work(); }); } : setTimeout,
    clearTimeout: fakeTimers ? clearImmediate : clearTimeout,
    fetch: async (_url: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      const status = statuses[requests++] || 200;
      if (status === 'stall') return new Promise(() => {});
      if (status === 'body_stall') return { status: 200, ok: true, json: () => new Promise(() => {}) };
      if (status === 'malformed') return { status: 200, ok: true, json: async () => { throw Error('HTML response'); } };
      if (typeof status === 'object') return { status: 200, ok: true, json: async () => status.body };
      return { status, ok: status === 200, json: async () => status === 200 ? { aliases: ['A'], enabled: false, active: null } : { message: 'private response' } };
    },
    require: (name: string) => name === './request-error' ? { FieldRequestError }
      : name === '@/lib/storage' ? { getApiToken: async () => token, getApiTokenForUser: async () => token }
        : { getPreferredApiBaseUrlCandidates: async () => ['https://primary.invalid', 'https://secondary.invalid'] },
  });
  return { api: module.exports, requests: () => requests, deadlines, signals, elapsed: () => elapsed };
}

test('field transport retains deterministic HTTP status and reports useful restoration advice without exposing response bodies', async () => {
  for (const [status, phrase] of [[401, 'Sign in'], [403, 'denied'], [404, 'HTTP 404'], [409, 'identity']] as const) {
    const h = apiHarness([status, status]);
    await assert.rejects(h.api.getTrackingRestorationContext('A'), (error: unknown) => {
      assert(error instanceof FieldRequestError); assert.equal(error.status, status);
      const advice = restorationFailure(error); assert(advice.message.includes(phrase)); assert(!advice.message.includes('private response')); return true;
    });
    assert.equal(h.requests(), 1);
  }
});

test('stalled first fetch or response body leaves time for the secondary restoration server', async () => {
  for (const first of ['stall', 'body_stall'] as const) {
    const h = apiHarness([first, 200], 'fixture', true);
    assert.equal((await h.api.getTrackingRestorationContext('A')).enabled, false);
    assert.equal(h.requests(), 2); assert.deepEqual(h.deadlines, [4000, 4000]);
    assert.equal(h.signals[0].aborted, true); assert.equal(h.elapsed(), 4000);
  }
});

test('total restoration deadline stays bounded and invalid successful bodies cannot masquerade as verified context', async () => {
  const stalled = apiHarness(['stall', 'stall'], 'fixture', true);
  await assert.rejects(stalled.api.getTrackingRestorationContext('A'), /timed out/);
  assert.equal(stalled.requests(), 2); assert.equal(stalled.elapsed(), 8000);
  const malformed = apiHarness(['malformed', 200]);
  assert.equal((await malformed.api.getTrackingRestorationContext('A')).enabled, false); assert.equal(malformed.requests(), 2);
});

test('mutating requests without explicit retry permission stay on one host even on timeout', async () => {
  const h = apiHarness(['stall', 200], 'fixture', true);
  await assert.rejects(h.api.uploadFieldPoints({ employeeId: 'A', companyId: 'office', id: 'session', startedAt: '2026-12-02T00:00:00Z' }, []), /timed out/);
  assert.equal(h.requests(), 1); assert.equal(h.elapsed(), 12000);
});

test('incomplete or foreign restoration evidence is never accepted as checkout or policy proof', async () => {
  const active = { id: 'checkin', userId: 'A', companyId: 'office', timestamp: '2026-12-02T04:00:00Z' };
  const invalid = [
    { aliases: ['A'], enabled: true }, // Missing active is not a confirmed checkout.
    { aliases: ['A'], enabled: 'false', active: null },
    { aliases: ['other'], enabled: true, active: null },
    { aliases: ['A', ''], enabled: true, active: null },
    { aliases: ['A'], enabled: true, active: false },
    ...[{ userId: 'other' }, { companyId: null }, { id: '' }, { timestamp: 'invalid' }].map(change => ({ aliases: ['A'], enabled: true, active: { ...active, ...change } })),
  ];
  for (const body of invalid) {
    const h = apiHarness([{ body }, 200]);
    const result = await h.api.getTrackingRestorationContext('A');
    assert.equal(result.active, null); assert.equal(h.requests(), 2, 'Malformed restoration must try the healthy eligible host');
    const failed = apiHarness([{ body }, { body }]);
    await assert.rejects(failed.api.getTrackingRestorationContext('A'), { status: 502 });
  }
  const valid = apiHarness([{ body: { aliases: ['A'], enabled: true, active } }]);
  assert.equal((await valid.api.getTrackingRestorationContext('A')).active.id, 'checkin');
  assert.equal(valid.requests(), 1);
});

test('transient server failures still fail over while missing credentials make no request', async () => {
  const h = apiHarness([503, 200]);
  assert.equal((await h.api.getTrackingRestorationContext('A')).enabled, false); assert.equal(h.requests(), 2);
  const unavailable = apiHarness([503, 503]);
  await assert.rejects(unavailable.api.getTrackingRestorationContext('A'), (error: unknown) => {
    assert.match(restorationFailure(error).message, /HTTP 503/); return true;
  });
  const signedOut = apiHarness([], null);
  await assert.rejects(signedOut.api.getTrackingRestorationContext('A'), { status: 401 }); assert.equal(signedOut.requests(), 0);
});
