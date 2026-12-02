import assert from 'node:assert/strict';
import test from 'node:test';
import { simplifyDisplayRoute, type DisplayRoutePoint } from '../lib/field-tracking/route-display';

function route(length: number): Array<DisplayRoutePoint & { sequence: number }> {
  return Array.from({ length }, (_unused, index) => ({
    sessionId: 'shift-a', latitude: 22 + index * 0.00001, longitude: 73,
    capturedAt: Date.parse('2026-12-01T01:00:00.000Z') + index * 5000, sequence: index + 1,
  }));
}

test('small routes retain every original detail without simplification', () => {
  const points = route(3000);
  assert.equal(simplifyDisplayRoute(points), points);
});

test('large route display preserves exact endpoints surrounding gaps and every session boundary', () => {
  const points = route(6001);
  for (let index = 3011; index < points.length; index += 1) points[index]!.capturedAt += 60 * 60_000;
  for (let index = 4507; index < points.length; index += 1) points[index]!.sessionId = 'shift-b';
  const output = simplifyDisplayRoute(points);
  for (const index of [0, 3010, 3011, 4506, 4507, 6000]) assert.ok(output.includes(points[index]!));
  assert.ok(output.length < points.length);
  for (let index = 1; index < output.length; index += 1) {
    const a = output[index - 1]!;
    const b = output[index]!;
    if (a.sessionId !== b.sessionId || a === points[3010]) continue;
    assert.ok(b.capturedAt - a.capturedAt <= 2 * 60_000, 'simplification must not manufacture a GPS gap');
  }
});

test('sharp turns and detailed movement are retained even beyond the old 3000-point cap', () => {
  const points = route(6001);
  for (let index = 0; index < points.length; index += 1) points[index]!.longitude += index % 2 ? 0.0001 : 0;
  const output = simplifyDisplayRoute(points);
  assert.equal(output.length, points.length);
});

test('timestamp reversals retain their exact boundary rather than bridging it', () => {
  const points = route(4000);
  points[3010]!.capturedAt = points[3009]!.capturedAt - 1000;
  const output = simplifyDisplayRoute(points);
  assert.ok(output.includes(points[3009]!));
  assert.ok(output.includes(points[3010]!));
});
