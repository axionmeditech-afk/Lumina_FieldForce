import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { processAttendanceLocationBatch } from '@/lib/attendance-background';
import { fieldTrackingConfig } from './config';
import { persistFieldLocation, recordFieldLocationDelivery } from './tracking/capture';
import { getActiveSession, setActiveSessionStates } from './tracking/database';
import { syncFieldOutbox } from './tracking/sync';
import { maybeSendFieldHeartbeat } from './tracking/heartbeat';

try {
  if (!TaskManager.isTaskDefined(fieldTrackingConfig.locationTaskName)) {
    TaskManager.defineTask(fieldTrackingConfig.locationTaskName, async ({ data, error }) => {
      const receivedAt = Date.now();
      // One delivery belongs to one shift. Never reassign the rest of a batch
      // after checkout/recovery changes the active session between awaits.
      // Field SQLite failure must not suppress the independent attendance path.
      const session = await getActiveSession().catch(() => null);
      if (session) await recordFieldLocationDelivery(session.id, receivedAt).catch(() => undefined);
      if (error || !data) {
        if (error) {
          if (session) await setActiveSessionStates(session.id, {
            last_tracker_error: (error.message || 'background_location_error').slice(0, 255),
            tracker_state: 'degraded', tracking_runtime_state: 'gps_degraded',
          }).catch(() => undefined);
          await Promise.allSettled([syncFieldOutbox(),
            session ? maybeSendFieldHeartbeat({ sessionId: session.id }) : Promise.resolve()]);
        }
        return;
      }
      // Process a copy in capture-time order. A later anchor must not make older
      // fixes in the same deferred batch look out of order. Invalid timestamps
      // still reach capture validation; do not rewrite times or invent points.
      const locations = [...((data as { locations?: Location.LocationObject[] }).locations ?? [])]
        .sort((a, b) => (Number.isFinite(a.timestamp) ? a.timestamp : 0) - (Number.isFinite(b.timestamp) ? b.timestamp : 0));
      let captured = 0;
      let captureError: string | null = null;
      let latestCaptured: Awaited<ReturnType<typeof persistFieldLocation>> = null;
      for (const location of locations) {
        if (!session) break;
        const point = await persistFieldLocation(location, 'background', session.id, receivedAt).catch((failure: unknown) => {
          captureError = failure instanceof Error ? failure.message : 'background_capture_failed';
          return null;
        });
        if (point) {
          captured += 1;
          latestCaptured = point;
        }
      }
      await processAttendanceLocationBatch(locations).catch(() => undefined);
      if (session && captureError) {
        await setActiveSessionStates(session.id, {
          tracker_state: 'degraded', last_tracker_error: captureError,
        }).catch(() => undefined);
      } else if (session && captured) {
        const usable = latestCaptured?.routeEligible || latestCaptured?.rejectionReason === 'stationary_noise';
        await setActiveSessionStates(session.id, {
          tracker_state: usable ? 'tracking' : 'degraded', last_tracker_error: '',
        }).catch(() => undefined);
      }
      // A callback is also an opportunity to drain retained offline evidence,
      // even when this stationary/degraded fix adds no geometry. Sync already
      // throttles attempts and avoids network work for an empty owned queue.
      // Upload latency must not hold the independent health report behind it.
      await Promise.allSettled([
        syncFieldOutbox(),
        session ? maybeSendFieldHeartbeat({ sessionId: session.id, locations, capturedPoint: latestCaptured }) : Promise.resolve(),
      ]);
    });
  }
} catch (error) {
  if (__DEV__) console.warn('Field tracking background task unavailable', error);
}
