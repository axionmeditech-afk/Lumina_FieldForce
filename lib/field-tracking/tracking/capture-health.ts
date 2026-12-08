import type { CaptureDiagnostics } from './capture-diagnostics';

/** A registered task and an empty queue do not prove native fixes are arriving. */
export function captureEvidenceHealth(diagnostics: CaptureDiagnostics | null, now: number, criticalMs: number) {
  const age = (value: string | null | undefined) => {
    const timestamp = value ? Date.parse(value) : NaN;
    return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= now ? now - timestamp : Infinity;
  };
  if (diagnostics?.lastStorageOutcome === 'failed') return {
    kind: 'storage_error' as const,
    healthy: false, title: 'Route points could not be saved',
    detail: 'The last local save failed. Check available phone storage, then open attendance and retry tracking. Previously saved points are retained; do not clear app data.',
  };
  if (!diagnostics?.lastCallbackAt) return {
    kind: 'waiting' as const,
    healthy: false, title: 'Waiting for location updates',
    detail: 'No native location callback is recorded for this shift yet. Open attendance to review tracking if this persists.',
  };
  if (age(diagnostics.lastCallbackAt) > criticalMs) return {
    kind: 'callback_gap' as const,
    healthy: false, title: 'Location updates need attention',
    detail: 'No recent location callback is recorded. Open attendance and retry tracking. Task registration alone does not confirm capture.',
  };
  if (age(diagnostics.lastAcceptedAt) > criticalMs) return {
    kind: 'fix_gap' as const,
    healthy: false, title: 'Waiting for a usable GPS fix',
    detail: 'Location callbacks are arriving, but no recent usable fix is recorded. Check device location and GPS accuracy.',
  };
  return { kind: 'receiving' as const, healthy: true, title: 'Location updates received', detail: 'Recent location callbacks and usable GPS fixes are recorded.' };
}
