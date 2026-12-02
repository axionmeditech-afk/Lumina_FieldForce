import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyLocation } from '../lib/field-tracking/tracking/filter';
import { readCaptureDiagnostics, recordCaptureDiagnostic } from '../lib/field-tracking/tracking/capture-diagnostics';
import type { RoutePoint } from '../lib/field-tracking/types';

const fix = (overrides: Record<string, unknown> = {}, timestamp = Date.parse('2026-12-01T06:00:05Z')): any => ({
  timestamp, mocked: false,
  coords: { latitude: 23.02, longitude: 72.57, accuracy: 10, speed: 2, heading: 0, ...overrides },
});
const previous: RoutePoint = {
  pointId: 'p', sessionId: 's', sequence: 1, latitude: 23.02, longitude: 72.57,
  accuracy: 10, speed: 0, heading: 0, battery: null, mocked: false,
  capturedAt: '2026-12-01T06:00:00Z', syncedAt: null, routeEligible: true, rejectionReason: null,
};

test('first fix cannot bypass timestamp, accuracy or mock validation', () => {
  for (const timestamp of [NaN, Infinity, 0, -1, 9e15]) {
    assert.equal(classifyLocation(fix({}, timestamp), null).rejectionReason, 'invalid_timestamp');
  }
  for (const accuracy of [0, -10]) {
    assert.equal(classifyLocation(fix({ accuracy }), null).rejectionReason, 'invalid_accuracy');
  }
  assert.equal(classifyLocation(fix({ accuracy: NaN }), null).rejectionReason, 'missing_accuracy');
  assert.equal(classifyLocation({ ...fix(), mocked: true }, null).rejectionReason, 'mock_location');
});

test('offline timestamps are retained while duplicate, out-of-order and impossible jumps are rejected', () => {
  assert.equal(classifyLocation(fix({ latitude: 23.0201 }), previous).routeEligible, true);
  assert.equal(classifyLocation(fix({}, Date.parse(previous.capturedAt)), previous).rejectionReason, 'out_of_order_timestamp');
  assert.equal(classifyLocation(fix({}, Date.parse(previous.capturedAt) - 1), previous).rejectionReason, 'out_of_order_timestamp');
  assert.equal(classifyLocation(fix({ latitude: 24 }), previous).rejectionReason, 'impossible_jump');
  assert.equal(classifyLocation(fix({ accuracy: 140 }), previous).rejectionReason, 'weak_accuracy');
});

test('capture diagnostics distinguish callbacks, filtering, coalescing, durable points and write failure without coordinates', () => {
  let state = readCaptureDiagnostics(null, 's');
  const event = { callbackAt: Date.parse('2026-12-01T07:00:00Z'), fixAt: Date.parse(previous.capturedAt), accuracy: 10, rejectionReason: null };
  state = recordCaptureDiagnostic(state, { ...event, outcome: 'stored' });
  state = recordCaptureDiagnostic(state, { ...event, outcome: 'coalesced', rejectionReason: 'stationary_noise' });
  state = recordCaptureDiagnostic(state, { ...event, outcome: 'stored', rejectionReason: 'weak_accuracy', accuracy: 140 });
  state = recordCaptureDiagnostic(state, { ...event, outcome: 'storage_failed' });
  assert.deepEqual([state.callbacks, state.stored, state.accepted, state.rejected, state.coalesced, state.storageFailures], [4, 2, 1, 2, 1, 1]);
  assert.equal(state.lastCallbackAt, '2026-12-01T07:00:00.000Z');
  assert.equal(state.lastAcceptedAt, '2026-12-01T06:00:00.000Z');
  assert.equal(state.lastRejectedReason, 'weak_accuracy');
  assert.equal(state.lastRejectedAccuracy, 140);
  assert.equal('latitude' in state, false);
  assert.equal('longitude' in state, false);
  assert.deepEqual(readCaptureDiagnostics(JSON.stringify(state), 'other-session'), readCaptureDiagnostics(null, 'other-session'));
  assert.deepEqual(readCaptureDiagnostics('invalid json', 's'), readCaptureDiagnostics(null, 's'));
});

test('diagnostic storage stays constant size over a full shift and excludes arbitrary payload fields', () => {
  let state = readCaptureDiagnostics(null, 's');
  for (let i = 0; i < 8640; i++) {
    state = recordCaptureDiagnostic(state, { callbackAt: 1_796_100_000_000 + i * 5000, fixAt: 1_796_100_000_000 + i * 5000,
      accuracy: 10, rejectionReason: null, outcome: 'stored' });
  }
  assert.equal(state.callbacks, 8640);
  assert.ok(JSON.stringify(state).length < 1000);
  const safe = readCaptureDiagnostics(JSON.stringify({ ...state, coordinates: [23, 72], token: 'secret' }), 's');
  assert.equal('coordinates' in safe, false);
  assert.equal('token' in safe, false);
});

test('future-dated fix is rejected and legacy future anchor does not poison recovery', () => {
  const now = Date.parse('2026-12-01T06:00:05Z');
  assert.equal(classifyLocation(fix({}, now + 10 * 60_000), null, now).rejectionReason, 'future_timestamp');
  assert.equal(classifyLocation(fix(), { ...previous, capturedAt: '2030-01-01T00:00:00Z' }, now).routeEligible, true);
});

test('attendance action fixes do not claim a native callback arrived', () => {
  const state = recordCaptureDiagnostic(readCaptureDiagnostics(null, 's'), {
    source: 'action', callbackAt: 1_796_100_000_000, fixAt: 1_796_100_000_000,
    accuracy: 10, rejectionReason: null, outcome: 'stored',
  });
  assert.equal(state.receivedFixes, 1);
  assert.equal(state.callbacks, 0);
  assert.equal(state.lastCallbackAt, null);
  assert.equal(state.accepted, 1);
});
