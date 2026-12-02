import type { TrackingRuntimeState } from '../types';

export function validCaptureTime(timestamp: number, now: number): string | null {
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= now + 5 * 60_000
    && timestamp <= 8.64e15 ? new Date(timestamp).toISOString() : null;
}

/** Liveness and usable GPS evidence are different signals. */
export function heartbeatRuntime(input: {
  capturedAt: string | null; accuracy: number | null; speed: number | null;
  rejectionReason: string | null; trackerError: string | null; previousState: string | null;
  now: number; maxAgeMs: number; accuracyLimitM: number;
}): TrackingRuntimeState {
  if (input.trackerError) return input.previousState === 'permission_blocked' ? 'permission_blocked' : 'gps_degraded';
  const timestamp = input.capturedAt ? Date.parse(input.capturedAt) : NaN;
  if (!Number.isFinite(timestamp) || timestamp > input.now + 5 * 60_000
    || input.now - timestamp > input.maxAgeMs) return 'gps_degraded';
  if (input.accuracy == null || !Number.isFinite(input.accuracy)
    || input.accuracy <= 0 || input.accuracy > input.accuracyLimitM) return 'gps_degraded';
  if (input.rejectionReason && input.rejectionReason !== 'stationary_noise') return 'gps_degraded';
  return input.rejectionReason === 'stationary_noise'
    || (input.speed != null && input.speed >= 0 && input.speed < 0.8) ? 'stationary' : 'tracking';
}
