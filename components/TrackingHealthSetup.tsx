import Ionicons from '@expo/vector-icons/Ionicons';
import * as Location from 'expo-location';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useAppTheme } from '@/contexts/ThemeContext';
import { useAuth } from '@/contexts/AuthContext';
import { readCaptureDiagnostics, type CaptureDiagnostics } from '@/lib/field-tracking/tracking/capture-diagnostics';
import { fieldTrackingConfig } from '@/lib/field-tracking/config';
import { getActiveSession, getLastPoint, getState, getLatestCaptureArchive } from '@/lib/field-tracking/tracking/database';
import type { CaptureArchive } from '@/lib/field-tracking/tracking/capture-archive';
import { uploadOutcomeLabel } from '@/lib/field-tracking/tracking/upload-diagnostics';
import { sessionReceiptTime } from '@/lib/field-tracking/tracking/session-telemetry';
import { router, useIsFocused } from 'expo-router';
import { captureEvidenceHealth } from '@/lib/field-tracking/tracking/capture-health';
import { readOwnedTrackingHealth } from '@/lib/field-tracking/tracking/owned-health';
import { readFieldPermissions } from '@/lib/field-tracking/tracking/tracker';

type HealthSnapshot = {
  observedAt: number;
  backgroundCapable: boolean;
  owner?: string;
  historyPending: boolean;
  diagnostics: CaptureDiagnostics | null;
  oldestPendingAt: string | null;
  lastAcknowledgedAt: string | null;
  manufacturer: string;
  precise: boolean;
  background: boolean;
  services: boolean;
  nativeTask: boolean | null;
  activeSession: boolean;
  lastCapturedAt: string | null;
  lastHeartbeatAt: string | null;
  pending: number;
  profile: string;
  error: string | null;
};

const initial: HealthSnapshot = {
  observedAt: 0, backgroundCapable: false, historyPending: false,
  diagnostics: null, oldestPendingAt: null, lastAcknowledgedAt: null,
  manufacturer: '', precise: false, background: false, services: false, nativeTask: null,
  activeSession: false, lastCapturedAt: null, lastHeartbeatAt: null, pending: 0, profile: 'waiting', error: null,
};

function ageLabel(value: string | null): string {
  const timestamp = value ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 'Not recorded';
  const elapsed = Date.now() - timestamp;
  if (elapsed < 0) return 'Future timestamp';
  const seconds = Math.floor(elapsed / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h ago`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m ago`;
}

export function TrackingHealthSetup() {
  const { colors } = useAppTheme();
  const { user } = useAuth();
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [storedSnapshot, setSnapshot] = useState(initial);
  const snapshot = storedSnapshot.owner === user?.id ? storedSnapshot : initial;
  const [busy, setBusy] = useState(false);
  const refreshGeneration = useRef(0);
  const refreshFlight = useRef<{ owner?: string; generation: number } | null>(null);
  const focused = useIsFocused();
  const savedHistoryScope = useMemo(() => ({ owner: user?.id, focused, showDiagnostics }), [user?.id, focused, showDiagnostics]);
  const [savedHistory, setSavedHistory] = useState<{ scope: typeof savedHistoryScope; status: 'loading' | 'ready' | 'error'; entry: CaptureArchive | null } | null>(null);
  const savedHistoryGeneration = useRef(0);
  const visibleHistory = savedHistory?.scope === savedHistoryScope ? savedHistory : null;

  useEffect(() => {
    const generation = savedHistoryGeneration;
    return () => { generation.current++; };
  }, [user?.id, focused, showDiagnostics]);

  const loadSavedHistory = useCallback(async () => {
    if (!user?.id || !focused || !showDiagnostics || AppState.currentState !== 'active') return;
    const owner = user.id, generation = ++savedHistoryGeneration.current;
    setSavedHistory({ scope: savedHistoryScope, status: 'loading', entry: null });
    try {
      const entry = await getLatestCaptureArchive(owner);
      if (generation === savedHistoryGeneration.current) setSavedHistory({ scope: savedHistoryScope, status: 'ready', entry });
    } catch {
      if (generation === savedHistoryGeneration.current) setSavedHistory({ scope: savedHistoryScope, status: 'error', entry: null });
    }
  }, [user, focused, showDiagnostics, savedHistoryScope]);

  const refresh = useCallback(async () => {
    if (!focused || AppState.currentState !== 'active') return;
    if (refreshFlight.current && refreshFlight.current.owner === user?.id) return;
    const generation = ++refreshGeneration.current;
    const flight = { owner: user?.id, generation };
    refreshFlight.current = flight;
    const current = () => refreshGeneration.current === generation;
    setBusy(true);
    try {
      if (!user?.id) { setSnapshot(initial); return; }
      const permissions = await readFieldPermissions();
      const { session, pending, oldestPendingAt, historyPending } = await readOwnedTrackingHealth(user.id);
      const ownedState = (key: string) => session ? getState(key) : Promise.resolve(null);
      const [nativeTask, lastPoint, heartbeatReceipt, profile, error, diagnosticJson, acknowledgement] = await Promise.all([
        permissions.backgroundCapable
          ? Location.hasStartedLocationUpdatesAsync(fieldTrackingConfig.locationTaskName).catch(() => null)
          : Promise.resolve(false),
        session ? getLastPoint(session.id) : Promise.resolve(null),
        ownedState('last_heartbeat_receipt'),
        ownedState('tracking_sampling_profile'),
        ownedState('last_tracker_error'),
        ownedState('capture_diagnostics'),
        ownedState('last_server_acknowledgement'),
      ]);
      if (session && (await getActiveSession())?.id !== session.id) {
        if (current()) setSnapshot({ ...initial, owner: user.id, error: 'Shift changed while reading health. Refresh to read the current shift.' });
        return;
      }
      if (!current()) return;
      const constants = Platform.constants as { Manufacturer?: string; Brand?: string };
      setSnapshot({
        observedAt: Date.now(), backgroundCapable: permissions.backgroundCapable,
        owner: user.id, historyPending: Boolean(historyPending),
        diagnostics: session ? readCaptureDiagnostics(diagnosticJson, session.id) : null,
        oldestPendingAt, lastAcknowledgedAt: session ? sessionReceiptTime(acknowledgement, session.id) : null,
        manufacturer: String(constants.Manufacturer || constants.Brand || Platform.OS),
        precise: permissions.precisePermission,
        background: permissions.backgroundPermission,
        services: permissions.locationServicesEnabled,
        nativeTask,
        activeSession: Boolean(session),
        lastCapturedAt: lastPoint?.capturedAt ?? null,
        lastHeartbeatAt: session ? sessionReceiptTime(heartbeatReceipt, session.id) : null,
        pending,
        profile: profile || 'waiting',
        error: error || null,
      });
    } catch {
      if (!current()) return;
      setSnapshot((current) => ({ ...(current.owner === user?.id ? current : initial), owner: user?.id,
        error: 'Tracking health could not be read. Tap refresh to retry.' }));
    } finally {
      if (refreshFlight.current === flight) refreshFlight.current = null;
      if (current()) setBusy(false);
    }
  }, [focused, user]);

  // Idle setup does not need active-shift polling. Resume/focus/manual refresh
  // remain immediate; uncertainty or retained work keeps the faster interval.
  const refreshIntervalMs = snapshot.observedAt > 0 && !snapshot.activeSession
    && snapshot.pending === 0 && !snapshot.historyPending && snapshot.nativeTask === false && !snapshot.error
    ? 60_000 : 15_000;

  useEffect(() => {
    if (!focused) return;
    const interval = setInterval(() => void refresh(), refreshIntervalMs);
    return () => clearInterval(interval);
  }, [focused, refresh, refreshIntervalMs]);

  useEffect(() => {
    if (!focused) return;
    const generationRef = refreshGeneration, flightRef = refreshFlight;
    const initialRefresh = setTimeout(() => void refresh(), 0);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
      else { generationRef.current++; flightRef.current = null; setBusy(false); }
    });
    return () => { generationRef.current++; flightRef.current = null; clearTimeout(initialRefresh); subscription.remove(); };
  }, [focused, refresh]);

  const isOppoFamily = /oppo|realme|oneplus/i.test(snapshot.manufacturer);
  const unexpectedRegistration = !snapshot.historyPending && snapshot.backgroundCapable && !snapshot.activeSession && snapshot.nativeTask === true;
  const checking = !snapshot.observedAt && !snapshot.error;
  const engineHealthy = snapshot.backgroundCapable && snapshot.nativeTask !== null && (snapshot.activeSession ? snapshot.nativeTask : !snapshot.nativeTask);
  const setupHealthy = snapshot.observedAt > 0 && (!snapshot.historyPending || snapshot.activeSession) && snapshot.backgroundCapable && snapshot.precise && snapshot.background && snapshot.services && engineHealthy && !snapshot.error;
  const captureHealth = captureEvidenceHealth(snapshot.diagnostics, snapshot.observedAt, fieldTrackingConfig.trackingGapCriticalMs);
  const trackingHealthy = setupHealthy && (!snapshot.activeSession || captureHealth.healthy);
  const title = fieldTrackingConfig.isExpoGo ? 'Background tracking unavailable in Expo Go' : checking ? 'Checking tracking setup' : !setupHealthy ? 'Tracking setup needs attention' : snapshot.activeSession ? captureHealth.title : 'Tracking setup ready';
  const queueDetail = snapshot.pending
    ? `${snapshot.pending} saved route point${snapshot.pending === 1 ? '' : 's'} waiting to upload.${snapshot.oldestPendingAt ? ` Oldest: ${ageLabel(snapshot.oldestPendingAt)}.` : ''}`
    : 'No route points waiting to upload.';
  const detail = fieldTrackingConfig.isExpoGo ? 'This preview can show the UI. Background route capture requires a development or production app.' : checking ? 'Reading saved tracking health and device permissions.' : snapshot.backgroundCapable && snapshot.nativeTask === null ? 'Native tracking registration could not be checked. Refresh to retry.' : unexpectedRegistration ? 'Native tracking is registered without an active local shift. Open attendance to reconcile tracking.' : !snapshot.backgroundCapable && snapshot.observedAt ? 'This app cannot run background tracking. Open a supported development or production app.' : snapshot.activeSession
    ? `${snapshot.nativeTask ? captureHealth.detail : 'Background tracking is not registered. Open attendance and retry tracking.'} ${queueDetail}`
    : snapshot.pending ? `Tracking is stopped. ${queueDetail}` : 'Tracking starts when you check in.';
  const checks = useMemo(() => [
    { label: 'Precise location', ready: snapshot.precise },
    { label: 'Allow all the time', ready: snapshot.background },
    { label: 'Device location services', ready: snapshot.services },
    { label: snapshot.activeSession ? 'Native tracking engine' : 'Native engine (starts after check-in)', ready: engineHealthy },
  ], [engineHealthy, snapshot]);

  const openBatterySettings = useCallback(async () => {
    if (Platform.OS !== 'android') return Linking.openSettings();
    try {
      await Linking.sendIntent('android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS');
    } catch {
      try { await Linking.sendIntent('android.settings.BATTERY_SAVER_SETTINGS'); }
      catch { await Linking.openSettings(); }
    }
  }, []);

  const openOppoStartupSettings = useCallback(async () => {
    if (Platform.OS !== 'android') return Linking.openSettings();
    try { await Linking.sendIntent('oppo.intent.action.OPPO_COMPONENT_SAFE'); }
    catch { await Linking.openSettings(); }
  }, []);

  return (
    <View style={[styles.card, { backgroundColor: colors.backgroundElevated, borderColor: colors.border, shadowColor: colors.cardShadow }]}>
      <View style={styles.header}>
        <View style={[styles.icon, { backgroundColor: `${trackingHealthy ? colors.success : colors.warning}16` }]}>
          <Ionicons name={trackingHealthy ? 'shield-checkmark-outline' : 'warning-outline'} size={23} color={trackingHealthy ? colors.success : colors.warning} />
        </View>
        <View style={styles.copy}>
          <Text style={[styles.title, { color: colors.text }]}>{title}</Text>
          <Text style={[styles.subtitle, { color: colors.textSecondary }]}>{detail}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Refresh tracking status" accessibilityState={{ busy, disabled: busy }} disabled={busy} onPress={() => void refresh()} style={[styles.refresh, { minWidth: 44, minHeight: 44, backgroundColor: `${colors.primary}12` }]}>
          <Ionicons name="refresh" size={18} color={colors.primary} />
        </Pressable>
      </View>

      {!fieldTrackingConfig.isExpoGo && !checking && (!setupHealthy || showDiagnostics) ? <View style={styles.checks}>
        {checks.map((check) => (
          <View key={check.label} style={styles.checkRow}>
            <Ionicons name={check.ready ? 'checkmark-circle' : 'alert-circle'} size={17} color={check.ready ? colors.success : colors.warning} />
            <Text style={[styles.checkLabel, { color: colors.textSecondary }]}>{check.label}</Text>
            <Text style={[styles.checkValue, { color: check.ready ? colors.success : colors.warning }]}>{check.ready ? 'Ready' : check.label.startsWith('Native') && snapshot.nativeTask === null ? 'Unknown' : 'Review'}</Text>
          </View>
        ))}
      </View> : null}

      {snapshot.activeSession || snapshot.pending > 0 || showDiagnostics ? <View style={[styles.telemetry, { backgroundColor: `${colors.primary}08`, borderColor: colors.borderLight }]}>
        <View style={styles.telemetryItem}><Text style={[styles.telemetryLabel, { color: colors.textTertiary }]}>Last GPS</Text><Text style={[styles.telemetryValue, { color: colors.text }]}>{ageLabel(snapshot.lastCapturedAt)}</Text></View>
        <View style={styles.telemetryItem}><Text style={[styles.telemetryLabel, { color: colors.textTertiary }]}>Heartbeat</Text><Text style={[styles.telemetryValue, { color: colors.text }]}>{ageLabel(snapshot.lastHeartbeatAt)}</Text></View>
        <View style={styles.telemetryItem}><Text style={[styles.telemetryLabel, { color: colors.textTertiary }]}>Pending upload</Text><Text style={[styles.telemetryValue, { color: colors.text }]}>{snapshot.pending}{snapshot.historyPending ? ' · history unverified' : ''}</Text></View>
      </View> : null}

      <Pressable accessibilityRole="button" accessibilityState={{ expanded: showDiagnostics }} onPress={() => setShowDiagnostics((value) => !value)} style={{ minHeight: 44, justifyContent: 'center' }}>
        <Text style={{ color: colors.primary, fontWeight: '700' }}>{showDiagnostics ? 'Hide diagnostics' : 'Show diagnostics'}</Text>
      </Pressable>
      {showDiagnostics ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: colors.textSecondary }}>Device: {snapshot.manufacturer || 'Not read'}</Text>
          <Text style={{ color: colors.textSecondary }}>Callback: {ageLabel(snapshot.diagnostics?.lastCallbackAt ?? null)} · Usable fix: {ageLabel(snapshot.diagnostics?.lastAcceptedAt ?? null)}</Text>
          <Text style={{ color: colors.textSecondary }}>Deliveries {snapshot.diagnostics?.deliveryCount ?? 'Not recorded'} · Native fixes {snapshot.diagnostics?.callbacks ?? 0}</Text>
          {snapshot.diagnostics?.deliveryCountingSince ? <Text style={{ color: colors.textTertiary }}>Delivery counting started {ageLabel(snapshot.diagnostics.deliveryCountingSince)}. One delivery can contain several fixes.</Text> : null}
          <Text style={{ color: colors.textSecondary }}>Received fixes {snapshot.diagnostics?.receivedFixes ?? 0} · Stored {snapshot.diagnostics?.stored ?? 0} · Usable {snapshot.diagnostics?.accepted ?? 0}</Text>
          <Text style={{ color: colors.textSecondary }}>Rejected {snapshot.diagnostics?.rejected ?? 0} · Coalesced {snapshot.diagnostics?.coalesced ?? 0} · Write failures {snapshot.diagnostics?.storageFailures ?? 0}</Text>
          {snapshot.diagnostics?.lastRejectedReason ? <Text style={{ color: colors.textSecondary }}>Last rejection: {snapshot.diagnostics.lastRejectedReason.replace(/_/g, ' ')}{snapshot.diagnostics.lastRejectedAccuracy != null ? ' · ±' + Math.round(snapshot.diagnostics.lastRejectedAccuracy) + ' m' : ''}</Text> : null}
          <Text style={{ color: colors.textSecondary }}>Oldest queued fix: {ageLabel(snapshot.oldestPendingAt)} · Server acknowledgement: {ageLabel(snapshot.lastAcknowledgedAt)}</Text>
          <Text style={{ color: colors.textTertiary }}>Registration does not prove callbacks are arriving. Foreground service and battery restrictions require a device check.</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Read previous shift summary" accessibilityState={{ busy: visibleHistory?.status === 'loading', disabled: visibleHistory?.status === 'loading' }} disabled={visibleHistory?.status === 'loading'} onPress={() => void loadSavedHistory()} style={{ minHeight: 44, justifyContent: 'center' }}>
            <Text style={{ color: colors.primary, fontWeight: '700' }}>{visibleHistory?.status === 'loading' ? 'Loading saved summary…' : visibleHistory ? 'Refresh previous shift summary' : 'Previous shift summary'}</Text>
          </Pressable>
          {visibleHistory?.status === 'error' ? <Text accessibilityRole="alert" style={{ color: colors.danger }}>Saved summary could not be read. Tap refresh to retry.</Text> : null}
          {visibleHistory?.status === 'ready' ? visibleHistory.entry ? <View style={{ gap: 4 }}>
            <Text style={{ color: colors.textSecondary }}>Previous shift · saved {ageLabel(visibleHistory.entry.recordedAt)}</Text>
            <Text style={{ color: colors.textSecondary }}>{visibleHistory.entry.capture.deliveryCount ?? 'Unknown'} deliveries · {visibleHistory.entry.capture.stored} fixes saved · {visibleHistory.entry.capture.storageFailures} save failures</Text>
            <Text style={{ color: colors.textSecondary }}>Last callback: {ageLabel(visibleHistory.entry.capture.lastCallbackAt)} · Excluded fixes: {visibleHistory.entry.capture.rejected}</Text>
            {visibleHistory.entry.upload ? <>
              <Text style={{ color: colors.textSecondary }}>{uploadOutcomeLabel(visibleHistory.entry.upload)}</Text>
              <Text style={{ color: colors.textSecondary }}>Uploads: {visibleHistory.entry.upload.attempts} attempts · {visibleHistory.entry.upload.failures} failed</Text>
              <Text style={{ color: colors.textSecondary }}>Acknowledged points: {visibleHistory.entry.upload.acceptedPoints} accepted · {visibleHistory.entry.upload.rejectedPoints} rejected</Text>
              <Text style={{ color: colors.textSecondary }}>Server acknowledgement: {ageLabel(visibleHistory.entry.upload.lastAcknowledgedAt)}</Text>
              <Text style={{ color: colors.textTertiary }}>Upload observations since {ageLabel(visibleHistory.entry.upload.countingSince)}. This is not a complete gap timeline.</Text>
            </> : <Text style={{ color: colors.textTertiary }}>Upload history not recorded for this shift.</Text>}
            <Text style={{ color: colors.textTertiary }}>Capture counts alone do not establish a gap cause or confirm upload.</Text>
          </View> : <Text style={{ color: colors.textTertiary }}>No saved shift summary for this account on this phone yet.</Text> : null}
        </View>
      ) : null}

      {snapshot.error ? <Text style={[styles.error, { color: colors.danger }]}>Tracking issue: {snapshot.error}</Text> : null}
      {snapshot.historyPending ? <Text accessibilityRole="alert" style={[styles.subtitle, { color: colors.warning }]}>Current-account data shown. Connect to verify historical tracking and queued points; saved routes are retained.</Text> : null}
      {(snapshot.activeSession || unexpectedRegistration) && !trackingHealthy ? <Pressable accessibilityRole="button" accessibilityLabel="Open attendance to review tracking" onPress={() => router.push('/(tabs)/attendance')} style={[styles.button, { borderColor: colors.border, minHeight: 48 }]}>
        <Ionicons name="navigate-outline" size={17} color={colors.primary} /><Text style={[styles.buttonText, { color: colors.primary }]}>Review tracking in attendance</Text>
      </Pressable> : null}
      {isOppoFamily && !fieldTrackingConfig.isExpoGo ? (
        <Text style={[styles.oemHint, { color: colors.textSecondary }]}>OPPO/Realme/OnePlus: set battery to Unrestricted and allow Auto launch, Secondary launch and Run in background.</Text>
      ) : null}
      {!fieldTrackingConfig.isExpoGo && (snapshot.activeSession || unexpectedRegistration) ? <Text style={[styles.oemHint, { color: colors.textSecondary }]}>After a phone restart, reopen Attendance. Android may restore task registration before location delivery resumes. Force-stop can prevent recovery until you reopen the app.</Text> : null}

      {!fieldTrackingConfig.isExpoGo ? <View style={styles.actions}>
        <Pressable onPress={() => void Linking.openSettings()} style={[styles.button, { borderColor: colors.border, backgroundColor: `${colors.primary}0C` }]}>
          <Ionicons name="settings-outline" size={17} color={colors.primary} /><Text style={[styles.buttonText, { color: colors.primary }]}>App settings</Text>
        </Pressable>
        <Pressable onPress={() => void openBatterySettings()} style={[styles.button, { borderColor: colors.border, backgroundColor: `${colors.primary}0C` }]}>
          <Ionicons name="battery-charging-outline" size={17} color={colors.primary} /><Text style={[styles.buttonText, { color: colors.primary }]}>Battery</Text>
        </Pressable>
        {isOppoFamily ? (
          <Pressable onPress={() => void openOppoStartupSettings()} style={[styles.button, { borderColor: colors.border, backgroundColor: `${colors.primary}0C` }]}>
            <Ionicons name="rocket-outline" size={17} color={colors.primary} /><Text style={[styles.buttonText, { color: colors.primary }]}>Auto launch</Text>
          </Pressable>
        ) : null}
      </View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 12, padding: 16, shadowOpacity: 0, elevation: 0, gap: 14 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  copy: { flex: 1, minWidth: 0 },
  title: { fontSize: 17, fontWeight: '800' },
  subtitle: { fontSize: 12, lineHeight: 18, marginTop: 3 },
  refresh: { width: 44, height: 44, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  checks: { gap: 9 },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  checkLabel: { flex: 1, fontSize: 14, fontWeight: '600' },
  checkValue: { fontSize: 11, fontWeight: '800' },
  telemetry: { borderWidth: 1, borderRadius: 15, padding: 11, flexDirection: 'row', gap: 8 },
  telemetryItem: { flex: 1, minWidth: 0 },
  telemetryLabel: { fontSize: 9, fontWeight: '700', textTransform: 'uppercase' },
  telemetryValue: { fontSize: 11, fontWeight: '800', marginTop: 3 },
  error: { fontSize: 11, lineHeight: 16, fontWeight: '600' },
  oemHint: { fontSize: 11, lineHeight: 17 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: { minHeight: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 11, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  buttonText: { fontSize: 13, fontWeight: '800' },
});
