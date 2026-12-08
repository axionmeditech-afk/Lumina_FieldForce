import React, { useCallback, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useAuth } from '@/contexts/AuthContext';
import { getDiagnosticHistoryPage, getDiagnosticGapEvidence } from '../api';
import { explainHistoricalGap, firstFixLatency, gapStorageEvidenceSchema, describeStoredGap, type DiagnosticHistory } from '../diagnostic-history';
import { gapIntervalLabel, type TrackingGapDiagnostic } from '../gap-diagnostics';
import { loadDiagnosticHistory } from './diagnostic-loader';

export function HistoricalDiagnostics({ employeeId, companyId, date, gaps, routeState }: {
  employeeId: string; companyId: string; date: string; gaps: TrackingGapDiagnostic[]; routeState: string;
}) {
  const { user } = useAuth();
  const [state, setState] = useState<{ key: string; history?: DiagnosticHistory; error?: string }>();
  const [version, setVersion] = useState(0), [shown, setShown] = useState(8);
  const key = `${user?.id}:${companyId}:${employeeId}:${date}:${version}`;
  useFocusEffect(useCallback(() => {
    let current = true;
    setState(undefined); setShown(8);
    if (user?.id) void loadDiagnosticHistory({ employeeId, companyId, date }, getDiagnosticHistoryPage, () => current)
      .then(history => { if (current) setState({ key, history }); })
      .catch(() => { if (current) setState({ key, error: 'Diagnostics could not be loaded. Refresh to retry.' }); });
    return () => { current = false; };
  }, [key, user?.id, companyId, employeeId, date]));
  const result = state?.key === key ? state : undefined;
  const history = result?.history;
  const latest = history?.samples.reduce<(DiagnosticHistory['samples'][number]) | null>((last, sample) =>
    !last || sample.observedAt > last.observedAt ? sample : last, null);
  const latencies = history?.samples.filter(s => firstFixLatency(s) != null) ?? [];
  const first = latencies.reduce<(typeof latencies)[number] | null>((last, s) => !last || s.sessionStartedAt < last.sessionStartedAt ? s : last, null);
  return <View style={styles.body}>
    <Text style={styles.text}>Recorded device observations · {date}. These are device reports, not continuous monitoring.</Text>
    {!result ? <ActivityIndicator accessibilityLabel="Loading historical diagnostics" /> : null}
    {result?.error ? <Text accessibilityRole="alert" style={styles.warning}>{result.error}</Text> : null}
    {history ? <>
      <Text style={styles.text}>{!history.available ? 'Server diagnostics unavailable. Update compatibility must be verified.'
        : `${history.samples.length} observations · ${history.complete ? 'All retained observations loaded' : 'Partial history'} · retained up to ${history.retentionDays} days`}</Text>
      <Text style={styles.text}>Route API: {routeState}. Map geometry is simplified; a server acknowledgement alone does not confirm map display.</Text>
      {first ? <Text style={styles.text}>First observed segment: check-in to first usable fix {firstFixLatency(first)}s.</Text> : null}
      {latest ? <Text style={styles.text}>Last observed {new Date(latest.observedAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })} IST: registration {latest.environment.registration}; location {latest.environment.services}; permission {latest.environment.foreground}, background {latest.environment.background}. Foreground service and battery restrictions were not observed.</Text> : null}
      {latest ? <Text style={styles.text}>Segment counters at that observation: {latest.capture ? `${latest.capture.deliveries ?? 'unknown'} deliveries, ${latest.capture.accepted} usable fixes, ${latest.capture.rejected} rejected, ${latest.capture.storageFailures} storage failures` : 'capture counters unknown'}. {latest.pendingPoints} points pending upload. {latest.upload ? `${latest.upload.attempts} upload attempts, ${latest.upload.failures} failures.` : 'Upload counters unknown.'}</Text> : null}
      {latest?.heartbeatAt ? <Text style={styles.text}>Last matching heartbeat receipt: {new Date(latest.heartbeatAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST. A heartbeat is not proof of GPS capture.</Text> : null}
      {!gaps.length ? <Text style={styles.text}>No loaded gap to correlate. This does not verify movement coverage.</Text> : null}
      {gaps.slice(0, shown).map((gap, i) => <View key={`${gap.sessionId}:${gap.from}:${i}`} style={styles.gap}>
        <Text style={styles.title}>{gapIntervalLabel(gap)}</Text>
        {explainHistoricalGap(gap, history).map(message => <Text key={message} style={styles.text}>{message}</Text>)}
        <StoredGapCheck key={`${key}:${gap.sessionId}:${gap.from}:${gap.to}`} employeeId={employeeId} companyId={companyId} gap={gap} />
      </View>)}
      {gaps.length > shown ? <Pressable accessibilityRole="button" onPress={() => setShown(n => n+8)} style={styles.button}><Text>Show more intervals</Text></Pressable> : null}
    </> : null}
    <Pressable accessibilityRole="button" accessibilityLabel="Refresh historical diagnostics" onPress={() => setVersion(n => n+1)} style={styles.button}><Text style={styles.title}>Refresh diagnostics</Text></Pressable>
  </View>;
}
function StoredGapCheck({ employeeId, companyId, gap }: { employeeId: string; companyId: string; gap: TrackingGapDiagnostic }) {
  const { user } = useAuth();
  const ownerKey = `${user?.id}:${companyId}:${employeeId}:${gap.sessionId}:${gap.from}:${gap.to}`;
  const [result, setResult] = useState<{ key: string; text: string }>();
  const [loading, setLoading] = useState(false);
  const alive = useRef(false), busy = useRef(false), generation = useRef(0);
  const latestKey = useRef(ownerKey);
  useFocusEffect(useCallback(() => { latestKey.current = ownerKey; generation.current++; alive.current = true; busy.current = false; setLoading(false); setResult(undefined);
    return () => { alive.current = false; generation.current++; }; }, [ownerKey]));
  const inspect = async () => {
    if (busy.current) return;
    const requestGeneration = generation.current;
    const current = () => alive.current && generation.current === requestGeneration && latestKey.current === ownerKey;
    busy.current = true; setLoading(true);
    try {
      const query = new URLSearchParams({ companyId, employeeId, from: gap.from, to: gap.to, ...(gap.sessionId ? { sessionId: gap.sessionId } : {}) });
      const evidence = gapStorageEvidenceSchema.parse(await getDiagnosticGapEvidence(query.toString()));
      if (current()) setResult({ key: ownerKey, text: describeStoredGap(evidence) });
    } catch {
      if (current()) setResult({ key: ownerKey, text: 'Stored point check unavailable. Retry when connected; no cause has been confirmed.' });
    } finally { if (generation.current === requestGeneration) busy.current = false; if (current()) setLoading(false); }
  };
  return <View>
    {result?.key === ownerKey ? <Text style={styles.text}>{result.text}</Text> : null}
    <Pressable accessibilityRole="button" disabled={loading} onPress={() => { void inspect(); }} style={styles.button}><Text style={styles.title}>{loading ? 'Checking stored points…' : 'Check stored points'}</Text></Pressable>
  </View>;
}
const styles = StyleSheet.create({ body: { gap: 10 }, text: { fontSize: 12, lineHeight: 18, color: '#475569' },
  title: { fontSize: 13, fontWeight: '600', color: '#172033' }, warning: { color: '#92400e', fontSize: 13 },
  gap: { gap: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#dce2e9', paddingTop: 10 },
  button: { minHeight: 44, paddingVertical: 12, justifyContent: 'center' },
});
