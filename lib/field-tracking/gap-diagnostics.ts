import { historicalEvidenceRejection as evidenceRejection, isTrackingEvidence as isUsableEvidence, isHistoricalRoutePoint, type KpiPoint } from './history-metrics';

export type TrackingGapDiagnostic = {
  kind?: 'attendance_start' | 'attendance_end' | 'attendance_no_fixes';
  sessionId?: string;
  from: string;
  to: string;
  minutes: number;
  excludedFixes?: number;
  stationaryFixes?: number;
  reasons?: string[];
};

const reasonLabels: Record<string, string> = {
  weak_accuracy: 'Poor accuracy', poor_accuracy: 'Poor accuracy',
  impossible_jump: 'Implausible jump', implausible_jump: 'Implausible jump',
  mock_location: 'Mock location', mocked: 'Mock location',
  stale_fix: 'Stale fix', invalid_timestamp: 'Invalid timestamp',
  out_of_order: 'Out-of-order fix', duplicate: 'Duplicate fix',
  out_of_order_timestamp: 'Out-of-order fix', future_timestamp: 'Future timestamp',
  reported_speed_impossible: 'Implausible speed', missing_accuracy: 'Missing accuracy',
  invalid_accuracy: 'Invalid accuracy', invalid_latitude: 'Invalid coordinate', invalid_longitude: 'Invalid coordinate',
};

export function isTrackingGapDiagnostics(value: unknown): value is TrackingGapDiagnostic[] {
  return Array.isArray(value) && value.every(gap => gap && typeof gap === 'object'
    && typeof gap.from === 'string' && Number.isFinite(Date.parse(gap.from))
    && typeof gap.to === 'string' && Date.parse(gap.to) > Date.parse(gap.from)
    && Number.isFinite(gap.minutes) && gap.minutes > 0
    && (gap.sessionId == null || typeof gap.sessionId === 'string')
    && (gap.kind == null || ['attendance_start', 'attendance_end', 'attendance_no_fixes'].includes(gap.kind))
    && [gap.excludedFixes, gap.stationaryFixes].every(count => count == null || Number.isSafeInteger(count) && count >= 0)
    && (gap.reasons == null || Array.isArray(gap.reasons) && gap.reasons.every((reason: unknown) => typeof reason === 'string' && reason.length <= 80)));
}

/** Stored evidence only: never infer native callback/network history from a gap. */
export function diagnoseTrackingGaps(points: readonly KpiPoint[], gapMs = 300_000,
  attendance: readonly { type: string; capturedAt: string }[] = [], dayBounds?: { start: number; end: number }): TrackingGapDiagnostic[] {
  const sessions = new Map<string, KpiPoint[]>();
  for (const point of points) {
    if (!Number.isFinite(point.capturedAt) || point.capturedAt <= 0 || point.capturedAt > 8.64e15) continue;
    if (dayBounds && (point.capturedAt < dayBounds.start || point.capturedAt >= dayBounds.end)) continue;
    const list = sessions.get(point.sessionId) ?? [];
    list.push(point); sessions.set(point.sessionId, list);
  }
  const gaps: TrackingGapDiagnostic[] = [];
  for (const [sessionId, fixes] of sessions) {
    fixes.sort((a, b) => a.capturedAt - b.capturedAt || a.sequence - b.sequence);
    let previous: KpiPoint | undefined;
    let between: KpiPoint[] = [];
    for (const point of fixes) {
      if (!isHistoricalRoutePoint(point)) {
        if (previous && point.capturedAt > previous.capturedAt) {
          between.push(point);
        }
        continue;
      }
      if (previous && point.capturedAt - previous.capturedAt > gapMs) {
        const interior = between.filter(fix => fix.capturedAt < point.capturedAt);
        const stationary = interior.filter(fix => isUsableEvidence(fix) && fix.rejectionReason === 'stationary_noise');
        const excluded = interior.filter(fix => !isUsableEvidence(fix));
        const reasons = new Set(excluded.map(fix => reasonLabels[evidenceRejection(fix) || ''] || 'Other filtering'));
        gaps.push({ sessionId, from: new Date(previous.capturedAt).toISOString(), to: new Date(point.capturedAt).toISOString(),
          minutes: Math.round((point.capturedAt - previous.capturedAt) / 60_000),
          excludedFixes: excluded.length, stationaryFixes: stationary.length, reasons: [...reasons].sort() });
      }
      previous = point; between = [];
    }
  }
  gaps.push(...attendanceBoundaryGaps(points, attendance, gapMs, dayBounds));
  return gaps.sort((a, b) => a.from.localeCompare(b.from) || (a.sessionId || '').localeCompare(b.sessionId || ''));
}

/** Closed, unambiguous pairs; bounds clip intervals, never attendance events. */
function attendanceBoundaryGaps(points: readonly KpiPoint[], attendance: readonly { type: string; capturedAt: string }[], gapMs: number, dayBounds?: { start: number; end: number }): TrackingGapDiagnostic[] {
  if (attendance.some(event => !event || typeof event.capturedAt !== 'string' || !Number.isFinite(Date.parse(event.capturedAt)))) return [];
  const events = attendance.map(event => ({ type: event.type, at: Date.parse(event.capturedAt) }))
    .filter(event => Number.isFinite(event.at) && ['checkin', 'checkout'].includes(event.type)).sort((a, b) => a.at - b.at);
  const windows: { from: number; to: number }[] = [];
  let opened: number | null = null;
  for (const event of events) {
    if (event.type === 'checkin') opened = opened == null ? event.at : NaN;
    else {
      if (opened != null && Number.isFinite(opened) && event.at > opened) {
        const from = Math.max(opened, dayBounds?.start ?? opened), to = Math.min(event.at, dayBounds?.end ?? event.at);
        if (to > from) windows.push({ from, to });
      }
      opened = null;
    }
  }
  if (!windows.length) return [];
  const ordered = points.filter(point => Number.isFinite(point.capturedAt) && point.capturedAt > 0 && point.capturedAt <= 8.64e15
    && (!dayBounds || point.capturedAt >= dayBounds.start && point.capturedAt < dayBounds.end))
    .slice().sort((a, b) => a.capturedAt - b.capturedAt);
  const usable = isUsableEvidence;
  const result: TrackingGapDiagnostic[] = [];
  let cursor = 0;
  for (const window of windows) {
    // A fix at an exact checkout/check-in boundary is evidence for both windows.
    while (cursor > 0 && ordered[cursor - 1]!.capturedAt >= window.from) cursor--;
    while (cursor < ordered.length && ordered[cursor]!.capturedAt < window.from) cursor++;
    const start = cursor;
    while (cursor < ordered.length && ordered[cursor]!.capturedAt <= window.to) cursor++;
    const within = ordered.slice(start, cursor);
    const accepted = within.filter(usable);
    const add = (from: number, to: number, kind: NonNullable<TrackingGapDiagnostic['kind']>) => {
      if (to - from <= gapMs) return;
      const excluded = within.filter(point => point.capturedAt >= from && point.capturedAt <= to && !usable(point));
      result.push({ kind, from: new Date(from).toISOString(), to: new Date(to).toISOString(), minutes: Math.round((to - from) / 60000),
        excludedFixes: excluded.length, stationaryFixes: 0,
        reasons: [...new Set(excluded.map(point => reasonLabels[evidenceRejection(point) || ''] || 'Other filtering'))].sort() });
    };
    if (!accepted.length) add(window.from, window.to, 'attendance_no_fixes');
    else {
      add(window.from, accepted[0]!.capturedAt, 'attendance_start');
      add(accepted.at(-1)!.capturedAt, window.to, 'attendance_end');
    }
  }
  return result;
}

export function gapIntervalLabel(gap: TrackingGapDiagnostic): string {
  if (gap.kind === 'attendance_start') return 'before first usable fix';
  if (gap.kind === 'attendance_end') return 'after last usable fix';
  if (gap.kind === 'attendance_no_fixes') return 'attendance window without usable fixes';
  return 'between route points';
}

export function describeGapEvidence(gap: TrackingGapDiagnostic): string {
  const evidence: string[] = [];
  if (gap.stationaryFixes) evidence.push(`${gap.stationaryFixes} stationary fixes recorded`);
  if (gap.excludedFixes) evidence.push(`${gap.excludedFixes} fixes excluded from the route${gap.reasons?.length ? ` (${gap.reasons.join(', ')})` : ''}`);
  if (gap.kind) return `${evidence.length ? evidence.join('. ') + '. ' : ''}Unverified attendance interval. Historical tracking policy is unknown here; this does not prove tracking was enabled or why fixes are missing.`;
  if (evidence.length) return `${evidence.join('. ')}. This explains those fixes, not the entire interval.`;
  return 'Cause unknown: saved route data cannot distinguish missing callbacks, local filtering or upload failure.';
}
