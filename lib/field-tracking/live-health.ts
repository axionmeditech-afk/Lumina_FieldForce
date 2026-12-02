import type { LiveEmployee } from './types';

export const LIVE_HEARTBEAT_MAX_AGE_MS = 2 * 60_000;
export const DELAYED_HEARTBEAT_MAX_AGE_MS = 5 * 60_000;

export function trackingRuntimeWarning(runtimeState?: string | null, runtimeError?: string | null): string | null {
  if (runtimeState === 'permission_blocked') return 'Location permission required';
  if (runtimeError) return 'Tracking interrupted';
  if (runtimeState === 'gps_degraded') return 'GPS degraded';
  if (runtimeState === 'sync_blocked' || runtimeState === 'offline_buffering') return 'Upload delayed';
  if (runtimeState === 'starting') return 'Starting tracker';
  if (runtimeState === 'stopping') return 'Tracker stopping';
  if (runtimeState && runtimeState !== 'tracking' && runtimeState !== 'stationary') return 'Tracker status unknown';
  return null;
}

export function deriveLiveTrackingStatus(input: {
  attendanceActive: boolean;
  trackingActive: boolean;
  heartbeatAt: string | null;
  capturedAt: string;
  runtimeState?: string | null;
  runtimeError?: string | null;
  now?: number;
}): LiveEmployee['status'] {
  if (input.attendanceActive && !input.trackingActive) return 'waiting';
  if (!input.attendanceActive || !input.trackingActive) return 'offline';
  const livenessAt = input.heartbeatAt || input.capturedAt;
  const timestamp = Date.parse(livenessAt);
  if (!Number.isFinite(timestamp)) return 'stale';
  const ageMs = Math.max(0, (input.now ?? Date.now()) - timestamp);
  // A heartbeat confirms communication, not successful GPS capture. Never let
  // a fresh error/blocked-state report paint a healthy green LIVE indicator.
  if (input.runtimeState === 'starting' && !input.runtimeError) return 'waiting';
  if (input.runtimeState === 'stopping') return 'offline';
  if (trackingRuntimeWarning(input.runtimeState, input.runtimeError)) {
    return ageMs <= DELAYED_HEARTBEAT_MAX_AGE_MS ? 'delayed' : 'stale';
  }
  if (ageMs <= LIVE_HEARTBEAT_MAX_AGE_MS) return 'live';
  if (ageMs <= DELAYED_HEARTBEAT_MAX_AGE_MS) return 'delayed';
  return 'stale';
}
