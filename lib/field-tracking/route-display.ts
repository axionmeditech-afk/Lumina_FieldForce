export type DisplayRoutePoint = {
  sessionId: string;
  latitude: number;
  longitude: number;
  capturedAt: number;
};

const GPS_GAP_MS = 5 * 60_000;
const DISPLAY_ANCHOR_MS = 2 * 60_000;
const TOLERANCE_METRES = 2;

function squaredDistanceToSegment(point: DisplayRoutePoint, from: DisplayRoutePoint, to: DisplayRoutePoint): number {
  const metresPerDegree = 111_195;
  const longitudeScale = metresPerDegree * Math.cos(from.latitude * Math.PI / 180);
  const longitudeDelta = (longitude: number) => ((longitude - from.longitude + 540) % 360) - 180;
  const x = longitudeDelta(point.longitude) * longitudeScale;
  const y = (point.latitude - from.latitude) * metresPerDegree;
  const dx = longitudeDelta(to.longitude) * longitudeScale;
  const dy = (to.latitude - from.latitude) * metresPerDegree;
  const lengthSquared = dx * dx + dy * dy;
  const ratio = lengthSquared ? Math.max(0, Math.min(1, (x * dx + y * dy) / lengthSquared)) : 0;
  return (x - ratio * dx) ** 2 + (y - ratio * dy) ** 2;
}

/**
 * Display-only simplification of large responses. Never change stored evidence
 * or KPI inputs. Preserve every session/gap endpoint, turns beyond two metres,
 * and two-minute time anchors. The threshold is not a hard point cap: detailed
 * geometry is retained even when the result exceeds it.
 */
export function simplifyDisplayRoute<T extends DisplayRoutePoint>(points: T[], threshold = 3000): T[] {
  if (points.length <= threshold) return points;
  const keep = new Set<number>();
  const simplifyChunk = (first: number, last: number) => {
    keep.add(first);
    keep.add(last);
    const pending: Array<[number, number]> = [[first, last]];
    while (pending.length) {
      const [left, right] = pending.pop()!;
      let farthest = -1;
      let maximumSquared = TOLERANCE_METRES ** 2;
      for (let index = left + 1; index < right; index += 1) {
        const distance = squaredDistanceToSegment(points[index]!, points[left]!, points[right]!);
        if (!Number.isFinite(distance) || distance > maximumSquared) {
          farthest = index;
          maximumSquared = distance;
        }
      }
      if (farthest < 0) continue;
      keep.add(farthest);
      pending.push([left, farthest], [farthest, right]);
    }
  };
  let first = 0;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]!;
    const current = points[index]!;
    const elapsed = current.capturedAt - previous.capturedAt;
    if (current.sessionId !== previous.sessionId || !Number.isFinite(elapsed) || elapsed <= 0 || elapsed > GPS_GAP_MS) {
      simplifyChunk(first, index - 1);
      first = index;
    } else if (current.capturedAt - points[first]!.capturedAt >= DISPLAY_ANCHOR_MS) {
      simplifyChunk(first, index);
      first = index;
    }
  }
  simplifyChunk(first, points.length - 1);
  return [...keep].sort((a, b) => a - b).map((index) => points[index]!);
}
