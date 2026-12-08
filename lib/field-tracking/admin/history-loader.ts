import { summarizeTrackingDay, mapDailyActivity, haversineMetres, localDateBounds, isHistoricalRoutePoint, type KpiPoint } from '../history-metrics';
import { simplifyDisplayRoute } from '../route-display';
import { diagnoseTrackingGaps } from '../gap-diagnostics';
import type { FieldTrackingDaily } from '../types';

export type DailyPage = Omit<FieldTrackingDaily, 'points' | 'attendance' | 'kpis'> & Partial<Pick<FieldTrackingDaily, 'points' | 'attendance' | 'kpis'>> & {
  rawPoints?: KpiPoint[];
  pagination?: { nextCursor: string | null; snapshot: string; total: number; pageSize: number; revision?: string; sourceTotal?: number; delta?: boolean };
};

// Lifetime follows the hook's single-day cache; no disk cache or cross-user global route list.
const evidence = new WeakMap<FieldTrackingDaily, { url: string; raw?: KpiPoint[]; count: number }>();
function remember(result: FieldTrackingDaily, url: string, raw?: KpiPoint[], count = 0): FieldTrackingDaily {
  evidence.set(result, { url, raw, count });
  return result;
}

/** Only publish a day assembled from one complete snapshot, never add page KPIs. */
export async function loadDailyHistory(
  url: string, token: string,
  fetchPage: <T>(url: string, token: string, timeout?: number) => Promise<T>,
  isCurrent: () => boolean,
  previous?: FieldTrackingDaily,
): Promise<FieldTrackingDaily> {
  const all: KpiPoint[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let first: DailyPage | undefined;
  let cursor: string | null = null;
  let loaded = 0;
  let restarted = false;
  let base = previous?.coverage?.complete && evidence.get(previous)?.url === url ? previous : undefined;
  let baseEvidence = base?.revision ? evidence.get(base) : undefined;
  let probing = !baseEvidence?.raw;
  while (true) {
    if (!isCurrent()) throw new Error('History selection changed.');
    let page: DailyPage;
    try {
      // Normal days already have complete server totals and compact geometry.
      // Download raw pages only when the server reports truncation.
      page = await fetchPage<DailyPage>(url + '&incremental=1&attendanceCoverage=2'
        + (base?.revision ? '&revision=' + encodeURIComponent(base.revision) : '')
        + (baseEvidence?.raw ? '&delta=1' : '')
        + (probing ? '' : '&pageSize=2000' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')), token, 12_000);
    } catch (error) {
      if (['HISTORY_CHANGED', 'INVALID_HISTORY_CURSOR'].includes((error as { code?: string }).code || '') && !restarted) {
        base = undefined; baseEvidence = undefined;
        restarted = true; probing = false; cursor = null; first = undefined; loaded = 0; all.length = 0; seen.clear(); cursors.clear(); continue;
      }
      throw error;
    }
    if (!isCurrent()) throw new Error('History selection changed.');
    if (!page.pagination) {
      if (first) throw new Error('Server changed during route loading. Refresh to retry.');
      if (probing && page.coverage?.complete === false) { probing = false; continue; }
      if (!page.kpis || !Array.isArray(page.points) || !Array.isArray(page.attendance)) throw new Error('Invalid daily history response.');
      if (page.routeUnchanged && (!base || !page.coverage?.complete)) throw new Error('Route revision has no matching local data.');
      return remember({ ...page, points: page.routeUnchanged ? base!.points : page.points, coverage: page.coverage ?? {
        complete: false, pointLimit: 0, returnedRawPoints: 0, reason: 'server_version',
      } } as FieldTrackingDaily, url); // Never infer completeness from an older server's missing metadata.
    }
    probing = false;
    if (!Array.isArray(page.rawPoints) || !page.coverage
      || !Number.isSafeInteger(page.pagination.total) || page.pagination.total < 0
      || !Number.isSafeInteger(page.coverage.returnedRawPoints) || page.coverage.returnedRawPoints < 0
      || page.coverage.returnedRawPoints > page.pagination.pageSize
      || page.coverage.returnedRawPoints < page.rawPoints.length
      || (first && (page.pagination.snapshot !== first.pagination?.snapshot
        || page.pagination.total !== first.pagination?.total || page.date !== first.date
        || page.pagination.delta !== first.pagination?.delta || page.pagination.sourceTotal !== first.pagination?.sourceTotal))) {
      throw new Error('Inconsistent route page. Refresh to retry.');
    }
    first ??= page;
    loaded += page.coverage.returnedRawPoints;
    for (const point of page.rawPoints) {
      const key = point.sessionId + ':' + point.sequence;
      if (seen.has(key)) throw new Error('Duplicate route page. Refresh to retry.');
      seen.add(key); all.push(point);
    }
    cursor = page.pagination.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error('Repeated route cursor. Refresh to retry.');
    if (cursor) cursors.add(cursor);
    if (loaded > page.pagination.total || (cursor && page.coverage.returnedRawPoints === 0)) throw new Error('Invalid route page progress.');
    if (!cursor) break;
    // Let input/selection changes run between pages on the mobile JS thread.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  if (!first?.pagination || !first.kpis || !Array.isArray(first.attendance) || loaded !== first.pagination.total) throw new Error('Route is incomplete. Refresh to retry.');
  let combined = all;
  let sourceCount = loaded;
  if (first.pagination.delta) {
    if (!baseEvidence?.raw || !base?.revision) throw new Error('Incremental route has no matching base.');
    const oldIds = new Set(baseEvidence.raw.map((point) => point.sessionId + ':' + point.sequence));
    if (all.some((point) => oldIds.has(point.sessionId + ':' + point.sequence))) throw new Error('Incremental route repeats earlier evidence.');
    sourceCount += baseEvidence.count;
    if (sourceCount !== first.pagination.sourceTotal) throw new Error('Incremental route is incomplete.');
    combined = all.length ? [...baseEvidence.raw, ...all].sort((a, b) => a.capturedAt - b.capturedAt || a.sessionId.localeCompare(b.sessionId) || a.sequence - b.sequence) : baseEvidence.raw;
  }
  const offset = Number(new URLSearchParams(url.split('?')[1]).get('tzOffsetMinutes') ?? 330);
  const summary = summarizeTrackingDay(combined, first.date, offset);
  const reuseGeometry = first.pagination.delta && loaded === 0;
  const reuseGaps = reuseGeometry && JSON.stringify(first.attendance) === JSON.stringify(base?.attendance)
    && JSON.stringify(first.attendanceContext) === JSON.stringify(base?.attendanceContext);
  const contextComplete = first.attendanceContext?.complete === true && Array.isArray(first.attendanceContext.events);
  const gapAttendance = contextComplete ? first.attendanceContext!.events : first.attendance;
  const bounds = localDateBounds(first.date, offset);
  const points = reuseGeometry ? [] : simplifyDisplayRoute(combined.filter(isHistoricalRoutePoint));
  const latest = combined.filter(isHistoricalRoutePoint).at(-1);
  // Visit distance is supplied by page one, whose latest fix may not be the day's latest.
  const nextVisit: FieldTrackingDaily['kpis']['nextVisit'] = first.kpis.nextVisit ? { ...first.kpis.nextVisit, distanceMetres: null } : null;
  const target = (first as DailyPage & { nextVisitCoordinate?: { latitude: number; longitude: number } }).nextVisitCoordinate;
  if (nextVisit && target && latest) nextVisit.distanceMetres = Math.round(haversineMetres(latest, target));
  return remember({
    date: first.date, attendance: first.attendance, attendanceContext: first.attendanceContext,
    revision: first.pagination.revision,
    coverage: { complete: true, pointLimit: first.pagination.pageSize, returnedRawPoints: sourceCount, reason: null },
    points: reuseGeometry ? base!.points : points.map((point) => ({ ...point, pointId: point.sessionId + ':' + point.sequence,
      capturedAt: new Date(point.capturedAt).toISOString(), heading: null, battery: null, mocked: false, syncedAt: null })),
    kpis: { ...first.kpis, ...summary, gapDiagnosticsIncludeAttendance: true, gapDiagnosticsIncludeOvernight: contextComplete, gapDiagnostics: reuseGaps && base?.kpis.gapDiagnostics ? base.kpis.gapDiagnostics : diagnoseTrackingGaps(combined, 300_000, gapAttendance, { start: bounds.start.getTime(), end: bounds.end.getTime() }), sessionStartedAt: combined[0] ? new Date(combined[0].capturedAt).toISOString() : first.kpis.sessionStartedAt, activity: mapDailyActivity(summary.activity), nextVisit },
  }, url, combined, sourceCount);
}
