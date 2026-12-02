import type * as Location from 'expo-location';
import { fieldTrackingSamplingPolicy } from '../sampling-policy';
import { haversineMetres } from '../geo';
import type { RoutePoint } from '../types';

export function classifyLocation(
  location: Location.LocationObject,
  previous: RoutePoint | null,
  receivedAt = Date.now(),
): { routeEligible: boolean; rejectionReason: string | null } {
  const { latitude, longitude, accuracy, speed } = location.coords;
  if (!Number.isFinite(location.timestamp) || Math.abs(location.timestamp) > 8.64e15 || location.timestamp <= 0) return { routeEligible: false, rejectionReason: 'invalid_timestamp' };
  if (location.timestamp > receivedAt + 5 * 60_000) return { routeEligible: false, rejectionReason: 'future_timestamp' };
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return { routeEligible: false, rejectionReason: 'invalid_latitude' };
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return { routeEligible: false, rejectionReason: 'invalid_longitude' };
  if (Boolean(location.mocked)) return { routeEligible: false, rejectionReason: 'mock_location' };
  if (accuracy == null || !Number.isFinite(accuracy)) return { routeEligible: false, rejectionReason: 'missing_accuracy' };
  if (accuracy <= 0) return { routeEligible: false, rejectionReason: 'invalid_accuracy' };
  if (accuracy > fieldTrackingSamplingPolicy.routeAccuracyLimitM) return { routeEligible: false, rejectionReason: 'weak_accuracy' };
  if (speed != null && speed > fieldTrackingSamplingPolicy.maxPlausibleSpeedMps) return { routeEligible: false, rejectionReason: 'reported_speed_impossible' };
  if (!previous) return { routeEligible: true, rejectionReason: null };

  const capturedAt = Number(location.timestamp);
  const previousAt = Date.parse(previous.capturedAt);
  // Recover from a legacy future-dated anchor without discarding later valid fixes.
  if (previousAt > receivedAt + 5 * 60_000) return { routeEligible: true, rejectionReason: null };
  if (!Number.isFinite(capturedAt) || capturedAt <= previousAt) return { routeEligible: false, rejectionReason: 'out_of_order_timestamp' };
  const distance = haversineMetres(previous, { latitude, longitude });
  const seconds = Math.max(0.25, (capturedAt - previousAt) / 1000);
  if (distance / seconds > fieldTrackingSamplingPolicy.maxPlausibleSpeedMps) return { routeEligible: false, rejectionReason: 'impossible_jump' };

  const reportedSpeed = speed == null || speed < 0 ? 0 : speed;
  const noiseGate = Math.min(12, Math.max(4, accuracy * 0.35));
  if (distance < noiseGate && reportedSpeed < 1 && seconds < 120) {
    return { routeEligible: false, rejectionReason: 'stationary_noise' };
  }
  return { routeEligible: true, rejectionReason: null };
}
