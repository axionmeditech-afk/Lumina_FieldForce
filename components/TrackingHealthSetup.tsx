import Ionicons from '@expo/vector-icons/Ionicons';
import * as Location from 'expo-location';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useAppTheme } from '@/contexts/ThemeContext';
import { useAuth } from '@/contexts/AuthContext';
import { readCaptureDiagnostics, type CaptureDiagnostics } from '@/lib/field-tracking/tracking/capture-diagnostics';
import { fieldTrackingConfig } from '@/lib/field-tracking/config';
import { getState } from '@/lib/field-tracking/tracking/database';
import { useIsFocused } from 'expo-router';
import { readOwnedTrackingHealth } from '@/lib/field-tracking/tracking/owned-health';
import { readFieldPermissions } from '@/lib/field-tracking/tracking/tracker';

type HealthSnapshot = {
  owner?: string;
  diagnostics: CaptureDiagnostics | null;
  oldestPendingAt: string | null;
  lastAcknowledgedAt: string | null;
  manufacturer: string;
  precise: boolean;
  background: boolean;
  services: boolean;
  nativeTask: boolean;
  activeSession: boolean;
  lastCapturedAt: string | null;
  lastHeartbeatAt: string | null;
  pending: number;
  profile: string;
  error: string | null;
};

const initial: HealthSnapshot = {
  diagnostics: null, oldestPendingAt: null, lastAcknowledgedAt: null,
  manufacturer: '', precise: false, background: false, services: false, nativeTask: false,
  activeSession: false, lastCapturedAt: null, lastHeartbeatAt: null, pending: 0, profile: 'waiting', error: null,
};

function ageLabel(value: string | null): string {
  const timestamp = value ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(timestamp)) return 'Not received';
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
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
  const focused = useIsFocused();

  const refresh = useCallback(async () => {
    if (!focused || AppState.currentState !== 'active') return;
    const generation = ++refreshGeneration.current;
    const current = () => refreshGeneration.current === generation;
    setBusy(true);
    try {
      if (!user?.id) { setSnapshot(initial); return; }
      const permissions = await readFieldPermissions();
      const { session, pending, oldestPendingAt } = await readOwnedTrackingHealth(user.id);
      const ownedState = (key: string) => session ? getState(key) : Promise.resolve(null);
      const [nativeTask, lastCapturedAt, lastHeartbeatAt, profile, error, diagnosticJson, lastAcknowledgedAt] = await Promise.all([
        permissions.backgroundCapable
          ? Location.hasStartedLocationUpdatesAsync(fieldTrackingConfig.locationTaskName).catch(() => false)
          : Promise.resolve(false),
        ownedState('last_captured_at'),
        ownedState('last_heartbeat_sent_at'),
        ownedState('tracking_sampling_profile'),
        ownedState('last_tracker_error'),
        ownedState('capture_diagnostics'),
        ownedState('last_server_acknowledged_at'),
      ]);
      if (!current()) return;
      const constants = Platform.constants as { Manufacturer?: string; Brand?: string };
      setSnapshot({
        owner: user.id,
        diagnostics: session ? readCaptureDiagnostics(diagnosticJson, session.id) : null,
        oldestPendingAt, lastAcknowledgedAt,
        manufacturer: String(constants.Manufacturer || constants.Brand || Platform.OS),
        precise: permissions.precisePermission,
        background: permissions.backgroundPermission,
        services: permissions.locationServicesEnabled,
        nativeTask,
        activeSession: Boolean(session),
        lastCapturedAt,
        lastHeartbeatAt,
        pending,
        profile: profile || 'waiting',
        error: error || null,
      });
    } catch {
      if (!current()) return;
      setSnapshot((current) => ({ ...(current.owner === user?.id ? current : initial), owner: user?.id,
        error: 'Tracking health could not be read. Tap refresh to retry.' }));
    } finally {
      if (current()) setBusy(false);
    }
  }, [focused, user]);

  useEffect(() => {
    if (!focused) return;
    const initialRefresh = setTimeout(() => void refresh(), 0);
    const interval = setInterval(() => void refresh(), 15_000);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    return () => { refreshGeneration.current++; clearTimeout(initialRefresh); clearInterval(interval); subscription.remove(); };
  }, [focused, refresh]);

  const isOppoFamily = /oppo|realme|oneplus/i.test(snapshot.manufacturer);
  const engineHealthy = !snapshot.activeSession || snapshot.nativeTask || fieldTrackingConfig.isExpoGo;
  const setupHealthy = snapshot.precise && snapshot.background && snapshot.services && engineHealthy && !snapshot.error;
  const title = setupHealthy ? 'Tracking setup ready' : 'Tracking setup needs attention';
  const detail = snapshot.activeSession
    ? snapshot.pending ? `${snapshot.pending} route point${snapshot.pending === 1 ? '' : 's'} waiting to upload` : 'No route points waiting to upload.'
    : 'Tracking starts when you check in.';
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
        <View style={[styles.icon, { backgroundColor: `${setupHealthy ? colors.success : colors.warning}16` }]}>
          <Ionicons name={setupHealthy ? 'shield-checkmark-outline' : 'warning-outline'} size={23} color={setupHealthy ? colors.success : colors.warning} />
        </View>
        <View style={styles.copy}>
          <Text style={[styles.title, { color: colors.text }]}>{title}</Text>
          <Text style={[styles.subtitle, { color: colors.textSecondary }]}>{detail}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Refresh tracking status" accessibilityState={{ busy, disabled: busy }} disabled={busy} onPress={() => void refresh()} style={[styles.refresh, { minWidth: 44, minHeight: 44, backgroundColor: `${colors.primary}12` }]}>
          <Ionicons name="refresh" size={18} color={colors.primary} />
        </Pressable>
      </View>

      <View style={styles.checks}>
        {checks.map((check) => (
          <View key={check.label} style={styles.checkRow}>
            <Ionicons name={check.ready ? 'checkmark-circle' : 'alert-circle'} size={17} color={check.ready ? colors.success : colors.warning} />
            <Text style={[styles.checkLabel, { color: colors.textSecondary }]}>{check.label}</Text>
            <Text style={[styles.checkValue, { color: check.ready ? colors.success : colors.warning }]}>{check.ready ? 'Ready' : 'Fix'}</Text>
          </View>
        ))}
      </View>

      <View style={[styles.telemetry, { backgroundColor: `${colors.primary}08`, borderColor: colors.borderLight }]}>
        <View style={styles.telemetryItem}><Text style={[styles.telemetryLabel, { color: colors.textTertiary }]}>Last GPS</Text><Text style={[styles.telemetryValue, { color: colors.text }]}>{ageLabel(snapshot.lastCapturedAt)}</Text></View>
        <View style={styles.telemetryItem}><Text style={[styles.telemetryLabel, { color: colors.textTertiary }]}>Heartbeat</Text><Text style={[styles.telemetryValue, { color: colors.text }]}>{ageLabel(snapshot.lastHeartbeatAt)}</Text></View>
        <View style={styles.telemetryItem}><Text style={[styles.telemetryLabel, { color: colors.textTertiary }]}>Device</Text><Text numberOfLines={1} style={[styles.telemetryValue, { color: colors.text }]}>{snapshot.manufacturer}</Text></View>
      </View>

      <Pressable accessibilityRole="button" accessibilityState={{ expanded: showDiagnostics }} onPress={() => setShowDiagnostics((value) => !value)} style={{ minHeight: 44, justifyContent: 'center' }}>
        <Text style={{ color: colors.primary, fontWeight: '700' }}>{showDiagnostics ? 'Hide diagnostics' : 'Show diagnostics'}</Text>
      </Pressable>
      {showDiagnostics ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: colors.textSecondary }}>Callback: {ageLabel(snapshot.diagnostics?.lastCallbackAt ?? null)} · Usable fix: {ageLabel(snapshot.diagnostics?.lastAcceptedAt ?? null)}</Text>
          <Text style={{ color: colors.textSecondary }}>Callbacks {snapshot.diagnostics?.callbacks ?? 0} · Received fixes {snapshot.diagnostics?.receivedFixes ?? 0} · Stored {snapshot.diagnostics?.stored ?? 0} · Usable {snapshot.diagnostics?.accepted ?? 0}</Text>
          <Text style={{ color: colors.textSecondary }}>Rejected {snapshot.diagnostics?.rejected ?? 0} · Coalesced {snapshot.diagnostics?.coalesced ?? 0} · Write failures {snapshot.diagnostics?.storageFailures ?? 0}</Text>
          {snapshot.diagnostics?.lastRejectedReason ? <Text style={{ color: colors.textSecondary }}>Last rejection: {snapshot.diagnostics.lastRejectedReason.replace(/_/g, ' ')}{snapshot.diagnostics.lastRejectedAccuracy != null ? ' · ±' + Math.round(snapshot.diagnostics.lastRejectedAccuracy) + ' m' : ''}</Text> : null}
          <Text style={{ color: colors.textSecondary }}>Oldest queued fix: {ageLabel(snapshot.oldestPendingAt)} · Server acknowledgement: {ageLabel(snapshot.lastAcknowledgedAt)}</Text>
          <Text style={{ color: colors.textTertiary }}>Registration does not prove callbacks are arriving. Foreground service and battery restrictions require a device check.</Text>
        </View>
      ) : null}

      {snapshot.error ? <Text style={[styles.error, { color: colors.danger }]}>Tracking issue: {snapshot.error}</Text> : null}
      {isOppoFamily ? (
        <Text style={[styles.oemHint, { color: colors.textSecondary }]}>OPPO/Realme/OnePlus: set battery to Unrestricted and allow Auto launch, Secondary launch and Run in background.</Text>
      ) : null}

      <View style={styles.actions}>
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
      </View>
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
