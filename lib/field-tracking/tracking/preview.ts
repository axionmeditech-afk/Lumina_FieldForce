import type { LocationObject } from "expo-location";
import type { RoutePoint, TrackingSession } from "../types";
import { isUsableLocationSample } from "../../location-evidence";

/** UI preview only. Attendance submission still collects fresh multi-sample evidence. */
export async function readTrackingPreview(
  userId: string, maxAccuracy: number,
  deps: { active: (id: string) => Promise<TrackingSession | null>; latest: (session: string) => Promise<RoutePoint | null> },
  now = Date.now(),
): Promise<LocationObject | null> {
  const session = await deps.active(userId);
  if (!session || session.employeeId !== userId || session.status !== "active") return null;
  const point = await deps.latest(session.id);
  if (!point || point.sessionId !== session.id || (!point.routeEligible && point.rejectionReason !== "stationary_noise")) return null;
  const location: LocationObject = {
    timestamp: Date.parse(point.capturedAt), mocked: point.mocked,
    coords: { latitude: point.latitude, longitude: point.longitude, accuracy: point.accuracy,
      speed: point.speed, heading: point.heading, altitude: null, altitudeAccuracy: null },
  };
  return isUsableLocationSample(location, now, maxAccuracy) ? location : null;
}
