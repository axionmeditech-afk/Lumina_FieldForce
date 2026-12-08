export type KpiPoint = {
  sessionId: string;
  sequence: number;
  latitude: number;
  longitude: number;
  accuracy: number | null;
  speed: number | null;
  capturedAt: number;
  routeEligible: boolean;
  rejectionReason: string | null;
};

type DailyTrackingSummary = {
  date: string;
  sessionCount: number;
  shiftSeconds: number;
  movingSeconds: number;
  haltSeconds: number;
  haltCount: number;
  activeHalt: boolean;
  distanceMetres: number;
  averageMovingSpeedKmh: number | null;
  totalPoints: number;
  acceptedPoints: number;
  gpsAccuracyMetres: number | null;
  lastCapturedAt: string | null;
  lastPointAgeSeconds: number | null;
  activity: FieldActivityEvent[];
};

export function normalizeTimezoneOffset(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(-720, Math.min(840, Math.round(parsed))) : 330;
}

export function localDateKey(milliseconds: number, offsetMinutes: number): string {
  return new Date(milliseconds + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

export function localDateBounds(date: string, offsetMinutes: number): { start: Date; end: Date } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('invalid_tracking_date');
  const localMidnightUtc = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(localMidnightUtc)) throw new Error('invalid_tracking_date');
  const startMs = localMidnightUtc - offsetMinutes * 60_000;
  return { start: new Date(startMs), end: new Date(startMs + 24 * 60 * 60 * 1000) };
}

export function monthDateBounds(month: string, offsetMinutes: number): { start: Date; end: Date; firstDate: string; nextDate: string } {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('invalid_tracking_month');
  const [year, monthNumber] = month.split('-').map(Number);
  if (!year || !monthNumber || monthNumber < 1 || monthNumber > 12) throw new Error('invalid_tracking_month');
  const firstDate = `${year.toString().padStart(4, '0')}-${monthNumber.toString().padStart(2, '0')}-01`;
  const nextMonthUtc = Date.UTC(year, monthNumber, 1);
  const nextDate = new Date(nextMonthUtc).toISOString().slice(0, 10);
  const start = localDateBounds(firstDate, offsetMinutes).start;
  const end = localDateBounds(nextDate, offsetMinutes).start;
  return { start, end, firstDate, nextDate };
}

export function summarizeTrackingDay(points: KpiPoint[], date: string, offsetMinutes: number, now = Date.now()): DailyTrackingSummary {
  const dayPoints = points
    .filter((point) => Number.isFinite(point.capturedAt) && localDateKey(point.capturedAt, offsetMinutes) === date)
    .sort((left, right) => left.capturedAt - right.capturedAt || left.sequence - right.sequence);
  // Route points describe travelled geometry. Stationary-noise points are not
  // drawn on the map, but are valuable evidence that the device stayed at the
  // same place. Keeping both sets separate prevents GPS jitter from inflating
  // distance while still allowing accurate halt durations.
  const accepted = dayPoints.filter(isTrackingEvidence);
  const bySession = new Map<string, KpiPoint[]>();
  for (const point of accepted) {
    const list = bySession.get(point.sessionId) ?? [];
    list.push(point);
    bySession.set(point.sessionId, list);
  }

  let shiftSeconds = 0;
  let movingSeconds = 0;
  let haltSeconds = 0;
  let haltCount = 0;
  let activeHalt = false;
  let distanceMetres = 0;
  const activity: FieldActivityEvent[] = [];
  const today = localDateKey(now, offsetMinutes);
  for (const sessionPoints of bySession.values()) {
    const first = sessionPoints[0];
    const last = sessionPoints.at(-1);
    if (!first || !last) continue;
    const recentlyActive = date === today && now - last.capturedAt >= 0 && now - last.capturedAt <= LIVE_POINT_FRESHNESS_MS;
    const derived = deriveFieldActivity(sessionPoints, recentlyActive ? now : last.capturedAt);
    shiftSeconds += observedTrackingSeconds(sessionPoints, recentlyActive ? now : null);
    movingSeconds += derived.movingSeconds;
    distanceMetres += gpsDistanceMetres(sessionPoints);
    haltSeconds += derived.totalHaltSeconds;
    haltCount += derived.haltCount;
    activeHalt = activeHalt || derived.activeHalt;
    activity.push(...derived.events);
  }
  const boundedHaltSeconds = Math.min(shiftSeconds, Math.max(0, Math.round(haltSeconds)));
  const boundedMovingSeconds = Math.min(
    Math.max(0, shiftSeconds - boundedHaltSeconds),
    Math.max(0, Math.round(movingSeconds)),
  );
  const latest = accepted.at(-1) ?? null;
  return {
    date,
    sessionCount: bySession.size,
    shiftSeconds,
    movingSeconds: boundedMovingSeconds,
    haltSeconds: boundedHaltSeconds,
    haltCount,
    activeHalt,
    distanceMetres: Math.round(distanceMetres),
    averageMovingSpeedKmh: boundedMovingSeconds >= 60 && distanceMetres > 0
      ? Number(((distanceMetres / boundedMovingSeconds) * 3.6).toFixed(1))
      : null,
    totalPoints: dayPoints.length,
    acceptedPoints: accepted.length,
    gpsAccuracyMetres: latest?.accuracy ?? null,
    lastCapturedAt: latest ? new Date(latest.capturedAt).toISOString() : null,
    lastPointAgeSeconds: latest ? Math.max(0, Math.floor((now - latest.capturedAt) / 1000)) : null,
    activity: activity.sort((left, right) => left.startedAt - right.startedAt),
  };
}

export function mapDailyActivity(events: FieldActivityEvent[]) {
  return events.slice(-12).reverse().map((event) => ({
    id: event.id,
    type: event.type,
    startedAt: new Date(event.startedAt).toISOString(),
    endedAt: event.endedAt == null ? null : new Date(event.endedAt).toISOString(),
    distanceMetres: Math.round(event.distanceMetres),
    start: { latitude: event.start.latitude, longitude: event.start.longitude },
    end: { latitude: event.end.latitude, longitude: event.end.longitude },
    active: event.active,
  }));
}

export function asDateMillis(value: unknown): number {
  const parsed = value instanceof Date ? value.getTime() : new Date(String(value || '')).getTime();
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function asIsoDate(value: unknown): string {
  const milliseconds = asDateMillis(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : new Date(0).toISOString();
}

export function mapKpiPoint(row: Record<string, unknown>): KpiPoint {
  return {
    sessionId: String(row.session_id || ''),
    sequence: Number(row.sequence_no || 0),
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    accuracy: row.accuracy == null ? null : Number(row.accuracy),
    speed: row.speed == null ? null : Number(row.speed),
    capturedAt: asDateMillis(row.captured_at),
    routeEligible: Boolean(row.route_eligible),
    rejectionReason: row.rejection_reason == null ? null : String(row.rejection_reason),
  };
}

export function isValidKpiPoint(point: KpiPoint): boolean {
  return Number.isFinite(point.latitude)
    && Number.isFinite(point.longitude)
    && Number.isFinite(point.capturedAt);
}

export function haversineMetres(
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number },
): number {
  const radians = (value: number) => value * Math.PI / 180;
  const latitudeDelta = radians(to.latitude - from.latitude);
  const longitudeDelta = radians(to.longitude - from.longitude);
  const formula = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(radians(from.latitude)) * Math.cos(radians(to.latitude)) * Math.sin(longitudeDelta / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.min(1, Math.sqrt(formula)));
}

const SIGNIFICANT_MOVEMENT_METRES = 1_000;
const MOVEMENT_ALERT_COOLDOWN_MS = 30 * 60_000;

export function evaluateSignificantMovement(input: {
  accumulatedMetres: number;
  lastAlertAt: Date | string | null;
  previousPoint: { latitude: number; longitude: number; capturedAt: Date | string } | null;
  points: Array<{ latitude: number; longitude: number; capturedAt: Date | string }>;
  now?: number;
}): { accumulatedMetres: number; shouldAlert: boolean; alertDistanceMetres: number } {
  let accumulated = Math.max(0, Number(input.accumulatedMetres) || 0);
  let previous = input.previousPoint;
  for (const point of input.points) {
    if (previous) {
      const elapsedSeconds = (new Date(point.capturedAt).getTime() - new Date(previous.capturedAt).getTime()) / 1000;
      const distance = haversineMetres(previous, point);
      if (elapsedSeconds > 0 && elapsedSeconds <= 3 * 60 && distance >= 5 && distance <= 5_000 && distance / elapsedSeconds <= 70) {
        accumulated += distance;
      }
    }
    previous = point;
  }
  const lastAlertMs = input.lastAlertAt ? new Date(input.lastAlertAt).getTime() : Number.NaN;
  const cooldownReady = !Number.isFinite(lastAlertMs) || (input.now ?? Date.now()) - lastAlertMs >= MOVEMENT_ALERT_COOLDOWN_MS;
  const shouldAlert = accumulated >= SIGNIFICANT_MOVEMENT_METRES && cooldownReady;
  return {
    accumulatedMetres: shouldAlert ? 0 : accumulated,
    shouldAlert,
    alertDistanceMetres: shouldAlert ? Math.round(accumulated) : 0,
  };
}

const MAX_OBSERVED_GAP_SECONDS = 3 * 60;
const LIVE_POINT_FRESHNESS_MS = 2 * 60_000;
const MINIMUM_HALT_SECONDS = 3 * 60;

/** Recheck legacy stored flags without rewriting evidence or inferring movement. */
export function historicalEvidenceRejection(point: KpiPoint): string | null {
  if (!Number.isFinite(point.latitude) || Math.abs(point.latitude) > 90) return 'invalid_latitude';
  if (!Number.isFinite(point.longitude) || Math.abs(point.longitude) > 180) return 'invalid_longitude';
  if (point.accuracy != null && (!Number.isFinite(point.accuracy) || point.accuracy <= 0)) return 'invalid_accuracy';
  if (point.accuracy != null && point.accuracy > 80) return 'weak_accuracy';
  return point.rejectionReason;
}

export function isHistoricalRoutePoint(point: KpiPoint): boolean {
  return point.routeEligible && !historicalEvidenceRejection(point);
}

export function isTrackingEvidence(point: KpiPoint): boolean {
  const reason = historicalEvidenceRejection(point);
  return (point.routeEligible && !reason) || reason === 'stationary_noise';
}

function gpsNoiseGateMetres(left: KpiPoint, right: KpiPoint): number {
  const leftAccuracy = Math.max(0, left.accuracy ?? 10);
  const rightAccuracy = Math.max(0, right.accuracy ?? 10);
  return Math.max(5, Math.min(25, Math.hypot(leftAccuracy, rightAccuracy) * 0.35));
}

export function gpsDistanceMetres(points: KpiPoint[]): number {
  return points.reduce((total, point, index) => {
    if (index === 0) return total;
    const previous = points[index - 1]!;
    const elapsedSeconds = (point.capturedAt - previous.capturedAt) / 1000;
    // A long data gap cannot be represented by a straight line reliably.
    if (elapsedSeconds <= 0 || elapsedSeconds > MAX_OBSERVED_GAP_SECONDS) return total;
    // Two stationary evidence samples describe dwell time, not travel.
    if (!previous.routeEligible && !point.routeEligible) return total;
    const distance = haversineMetres(previous, point);
    if (distance <= gpsNoiseGateMetres(previous, point)) return total;
    if (distance / elapsedSeconds > 70) return total;
    return total + distance;
  }, 0);
}

export function observedTrackingSeconds(points: KpiPoint[], liveNow: number | null): number {
  let seconds = 0;
  for (let index = 1; index < points.length; index += 1) {
    const elapsed = (points[index]!.capturedAt - points[index - 1]!.capturedAt) / 1000;
    if (elapsed > 0 && elapsed <= MAX_OBSERVED_GAP_SECONDS) seconds += elapsed;
  }
  const last = points.at(-1);
  if (last && liveNow != null) {
    seconds += Math.max(0, Math.min(MAX_OBSERVED_GAP_SECONDS, (liveNow - last.capturedAt) / 1000));
  }
  return Math.round(seconds);
}

function splitContinuousPointRanges(points: KpiPoint[]): Array<{ start: number; end: number }> {
  if (!points.length) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let index = 1; index < points.length; index += 1) {
    const elapsed = (points[index]!.capturedAt - points[index - 1]!.capturedAt) / 1000;
    if (elapsed <= 0 || elapsed > MAX_OBSERVED_GAP_SECONDS) {
      ranges.push({ start, end: index - 1 });
      start = index;
    }
  }
  ranges.push({ start, end: points.length - 1 });
  return ranges;
}

type FieldActivityEvent = {
  id: string;
  type: 'movement' | 'halt';
  startedAt: number;
  endedAt: number | null;
  distanceMetres: number;
  start: KpiPoint;
  end: KpiPoint;
  active: boolean;
};

export function deriveFieldActivity(points: KpiPoint[], now: number): {
  totalHaltSeconds: number;
  movingSeconds: number;
  haltCount: number;
  activeHalt: boolean;
  events: FieldActivityEvent[];
} {
  const haltRanges: { start: number; end: number; active: boolean; durationSeconds: number }[] = [];

  for (const range of splitContinuousPointRanges(points)) {
    for (let start = range.start; start < range.end;) {
      let end = start;
      const anchor = points[start]!;
      while (end + 1 <= range.end) {
        const next = points[end + 1]!;
        const radius = Math.max(25, Math.min(50, Math.max(anchor.accuracy ?? 10, next.accuracy ?? 10) * 1.25));
        if (haversineMetres(anchor, next) > radius) break;
        end += 1;
      }

      const startedAt = anchor.capturedAt;
      const endedAt = points[end]!.capturedAt;
      const durationSeconds = Math.max(0, (endedAt - startedAt) / 1000);
      const isLatestCluster = end === points.length - 1 && now - endedAt >= 0 && now - endedAt <= LIVE_POINT_FRESHNESS_MS;
      if (end > start && durationSeconds >= MINIMUM_HALT_SECONDS) {
        haltRanges.push({
          start,
          end,
          active: isLatestCluster,
          durationSeconds: isLatestCluster ? Math.max(durationSeconds, (now - startedAt) / 1000) : durationSeconds,
        });
        start = end + 1;
      } else {
        start += 1;
      }
    }
  }

  const events: FieldActivityEvent[] = [];
  const addMovement = (fromIndex: number, toIndex: number) => {
    if (toIndex <= fromIndex) return;
    const from = points[fromIndex]!;
    const to = points[toIndex]!;
    const distanceMetres = gpsDistanceMetres(points.slice(fromIndex, toIndex + 1));
    if (distanceMetres < 5) return;
    events.push({
      id: `move-${from.capturedAt}-${to.capturedAt}`,
      type: 'movement',
      startedAt: from.capturedAt,
      endedAt: to.capturedAt,
      distanceMetres,
      start: from,
      end: to,
      active: false,
    });
  };

  for (const range of splitContinuousPointRanges(points)) {
    let cursor = range.start;
    const rangeHalts = haltRanges.filter((halt) => halt.start >= range.start && halt.end <= range.end);
    rangeHalts.forEach((halt) => {
      addMovement(cursor, halt.start);
      const from = points[halt.start]!;
      const to = points[halt.end]!;
      events.push({
        id: `halt-${from.capturedAt}-${to.capturedAt}`,
        type: 'halt',
        startedAt: from.capturedAt,
        endedAt: halt.active ? null : to.capturedAt,
        distanceMetres: haversineMetres(from, to),
        start: from,
        end: to,
        active: halt.active,
      });
      cursor = halt.end;
    });
    addMovement(cursor, range.end);
  }

  const movingSeconds = events
    .filter((event) => event.type === 'movement')
    .reduce((total, event) => total + Math.max(0, ((event.endedAt ?? event.startedAt) - event.startedAt) / 1000), 0);

  return {
    totalHaltSeconds: Math.round(haltRanges.reduce((total, halt) => total + halt.durationSeconds, 0)),
    movingSeconds: Math.round(movingSeconds),
    haltCount: haltRanges.length,
    activeHalt: haltRanges.some((halt) => halt.active),
    events,
  };
}

