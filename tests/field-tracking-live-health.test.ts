import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveLiveTrackingStatus, trackingRuntimeWarning } from '../lib/field-tracking/live-health';

const now = Date.parse('2026-11-23T06:00:00.000Z');

test('fresh heartbeat never hides native, permission, GPS or upload failures', () => {
  for (const runtimeState of ['permission_blocked', 'gps_degraded', 'sync_blocked', 'offline_buffering', 'unknown_state']) {
    assert.equal(deriveLiveTrackingStatus({ attendanceActive: true, trackingActive: true,
      heartbeatAt: '2026-11-23T05:59:59.000Z', capturedAt: '2026-11-23T05:59:58.000Z', runtimeState, now }), 'delayed');
    assert(trackingRuntimeWarning(runtimeState));
  }
  assert.equal(deriveLiveTrackingStatus({ attendanceActive: true, trackingActive: true,
    heartbeatAt: '2026-11-23T05:59:59.000Z', capturedAt: '2026-11-23T05:59:58.000Z',
    runtimeState: 'stationary', runtimeError: 'native_start_failed', now }), 'delayed');
  assert.equal(trackingRuntimeWarning('stationary', 'native_start_failed'), 'Tracking interrupted');
});

test('starting and stopping heartbeats do not claim confirmed tracking', () => {
  const input = { attendanceActive: true, trackingActive: true,
    heartbeatAt: '2026-11-23T05:59:59.000Z', capturedAt: '2026-11-23T05:59:58.000Z', now };
  assert.equal(deriveLiveTrackingStatus({ ...input, runtimeState: 'starting' }), 'waiting');
  assert.equal(deriveLiveTrackingStatus({ ...input, runtimeState: 'stopping' }), 'offline');
  assert.equal(deriveLiveTrackingStatus({ ...input, runtimeState: 'stationary' }), 'live');
});

test('a fresh engine heartbeat keeps a stationary employee live when the route point is old', () => {
  assert.equal(deriveLiveTrackingStatus({
    attendanceActive: true,
    trackingActive: true,
    heartbeatAt: '2026-11-23T05:59:30.000Z',
    capturedAt: '2026-11-23T05:40:00.000Z',
    now,
  }), 'live');
});

test('heartbeat age distinguishes delayed and stale tracking engines', () => {
  assert.equal(deriveLiveTrackingStatus({
    attendanceActive: true,
    trackingActive: true,
    heartbeatAt: '2026-11-23T05:57:30.000Z',
    capturedAt: '2026-11-23T05:57:00.000Z',
    now,
  }), 'delayed');
  assert.equal(deriveLiveTrackingStatus({
    attendanceActive: true,
    trackingActive: true,
    heartbeatAt: '2026-11-23T05:50:00.000Z',
    capturedAt: '2026-11-23T05:50:00.000Z',
    now,
  }), 'stale');
});

test('attendance and session ownership remain the source of truth', () => {
  assert.equal(deriveLiveTrackingStatus({
    attendanceActive: true,
    trackingActive: false,
    heartbeatAt: null,
    capturedAt: '2026-11-23T05:59:59.000Z',
    now,
  }), 'waiting');
  assert.equal(deriveLiveTrackingStatus({
    attendanceActive: false,
    trackingActive: true,
    heartbeatAt: '2026-11-23T05:59:59.000Z',
    capturedAt: '2026-11-23T05:59:59.000Z',
    now,
  }), 'offline');
});
