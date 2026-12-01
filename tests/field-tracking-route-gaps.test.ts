import assert from 'node:assert/strict';
import test from 'node:test';
import { splitTrackedRoute, trackingGaps } from '../lib/field-tracking/route-gaps';
import type { RoutePoint } from '../lib/field-tracking/types';

function point(sessionId: string, minute: number, eligible = true): RoutePoint {
  return {
    pointId: `${sessionId}:${minute}`,
    sessionId,
    sequence: minute,
    latitude: 22.3 + minute / 10000,
    longitude: 73.2,
    accuracy: 15,
    speed: 2,
    heading: null,
    battery: null,
    mocked: false,
    capturedAt: new Date(Date.parse('2026-11-26T03:00:00.000Z') + minute * 60_000).toISOString(),
    syncedAt: null,
    routeEligible: eligible,
    rejectionReason: eligible ? null : 'weak_accuracy',
  };
}

test('history route never connects an unobserved GPS gap', () => {
  const points = [point('shift-a', 0), point('shift-a', 2), point('shift-a', 90), point('shift-a', 92)];
  assert.deepEqual(splitTrackedRoute(points).map((segment) => segment.map((item) => item.sequence)), [[0, 2], [90, 92]]);
  assert.deepEqual(trackingGaps(points).map((gap) => gap.minutes), [88]);
});

test('separate check-ins never become one travelled route', () => {
  const points = [point('shift-a', 0), point('shift-a', 1), point('shift-b', 2), point('shift-b', 3)];
  assert.equal(splitTrackedRoute(points).length, 2);
  assert.equal(trackingGaps(points).length, 0);
});

test('rejected points never count as verified movement', () => {
  const points = [point('shift-a', 0), point('shift-a', 2, false), point('shift-a', 12)];
  assert.deepEqual(splitTrackedRoute(points).map((segment) => segment.length), [1, 1]);
  assert.equal(trackingGaps(points)[0]?.minutes, 12);
});
