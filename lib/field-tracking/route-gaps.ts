import type { RoutePoint } from './types';

export const ROUTE_GAP_MS = 5 * 60_000;

/** Never draw a travelled line across missing GPS evidence or a new session. */
export function splitTrackedRoute(points: RoutePoint[], gapMs = ROUTE_GAP_MS): RoutePoint[][] {
  const segments: RoutePoint[][] = [];
  let previous: RoutePoint | null = null;
  for (const point of points) {
    if (!point.routeEligible) continue;
    const previousTime = previous ? Date.parse(previous.capturedAt) : Number.NaN;
    const currentTime = Date.parse(point.capturedAt);
    if (!previous || previous.sessionId !== point.sessionId || !Number.isFinite(previousTime)
      || !Number.isFinite(currentTime) || currentTime - previousTime > gapMs || currentTime < previousTime) {
      segments.push([]);
    }
    segments[segments.length - 1]!.push(point);
    previous = point;
  }
  return segments;
}

export function trackingGaps(points: RoutePoint[], gapMs = ROUTE_GAP_MS): Array<{ from: string; to: string; minutes: number }> {
  const gaps: Array<{ from: string; to: string; minutes: number }> = [];
  let previous: RoutePoint | null = null;
  for (const point of points) {
    if (!point.routeEligible) continue;
    const elapsed = previous ? Date.parse(point.capturedAt) - Date.parse(previous.capturedAt) : 0;
    if (previous && previous.sessionId === point.sessionId && Number.isFinite(elapsed) && elapsed > gapMs) {
      gaps.push({ from: previous.capturedAt, to: point.capturedAt, minutes: Math.round(elapsed / 60_000) });
    }
    previous = point;
  }
  return gaps;
}
