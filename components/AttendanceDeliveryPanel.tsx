import React, { useEffect, useRef, useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import * as Crypto from 'expo-crypto';
import { useAppTheme } from '@/contexts/ThemeContext';
import { getAttendanceDeliveryHistory, getAttendanceDeliveryStatus, reconcileAttendanceDeliveryRemote, type AttendanceDeliveryAudit, type AttendanceDeliveryDecision, type AttendanceDeliveryStatus } from '@/lib/attendance-api';

/** Explicit refresh only: no extra attendance-screen polling or hidden requests. */
export function AttendanceDeliveryPanel() {
  const { colors } = useAppTheme();
  const [data,setData] = useState<AttendanceDeliveryStatus | null>(null);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [visible,setVisible] = useState(8);
  const [search,setSearch] = useState('');
  const [selected,setSelected] = useState<AttendanceDeliveryStatus['items'][number] | null>(null);
  const [action,setAction] = useState<AttendanceDeliveryDecision['action'] | null>(null);
  const [reference,setReference] = useState(''), [reason,setReason] = useState(''), [confirmed,setConfirmed] = useState(false);
  const [success,setSuccess] = useState(''), [history,setHistory] = useState<AttendanceDeliveryAudit[]>([]);
  const submission = useRef<{ key:string;requestId:string } | null>(null);
  const alive = useRef(true), inFlight = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; },[]);
  const refresh = async () => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError('');
    try { const next = await getAttendanceDeliveryStatus(search.trim()); if (alive.current) { setData(next); setVisible(8); setSelected(null); } }
    catch { if (alive.current) setError('Could not refresh payroll sync. Try again.'); }
    finally { inFlight.current = false; if (alive.current) setBusy(false); }
  };
  const review = async (item:AttendanceDeliveryStatus['items'][number]) => {
    if (inFlight.current) return;
    setSelected(item); setAction(null); setReference(''); setReason(''); setConfirmed(false); setHistory([]); setError(''); setSuccess('');
    inFlight.current=true; setBusy(true);
    try { const next = await getAttendanceDeliveryHistory(item.attendanceId); if (alive.current) setHistory(next.items); }
    catch { if (alive.current) setError('Could not load review history. Refresh before making a decision.'); }
    finally { inFlight.current=false; if (alive.current) setBusy(false); }
  };
  const save = async () => {
    if (!selected || !action || !confirmed || inFlight.current || reference.trim().length<3 || reason.trim().length<5) return;
    const key = JSON.stringify([selected.attendanceId,selected.attempts,action,reference.trim(),reason.trim()]);
    if (submission.current?.key !== key) submission.current={ key,requestId:Crypto.randomUUID() };
    inFlight.current=true; setBusy(true); setError('');
    try {
      const result = await reconcileAttendanceDeliveryRemote(selected.attendanceId,{ requestId:submission.current.requestId,expectedAttempts:selected.attempts,action,evidenceReference:reference.trim(),reason:reason.trim(),confirmed:true });
      if (!alive.current) return;
      setSuccess(`${result.replayed ? 'This decision was already saved.' : result.status === 'delivered' ? 'Receipt confirmation saved.' : 'Retry approval saved.'} Review ID: ${result.requestId}`);
      setSelected(null);
      try { const next = await getAttendanceDeliveryStatus(search.trim()); if (alive.current) setData(next); }
      catch { if (alive.current) setError('Decision saved. Refresh to see the latest delivery status.'); }
    } catch (failure) { if (alive.current) setError(failure instanceof Error ? failure.message : 'Decision not confirmed. Retry the same decision or refresh status.'); }
    finally { inFlight.current=false; if (alive.current) setBusy(false); }
  };
  return <View style={{ padding:16,gap:10,borderWidth:1,borderColor:colors.border,borderRadius:12,marginVertical:12 }}>
    <View style={{ flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:12 }}>
      <Text style={{ color:colors.text,fontSize:16,fontWeight:'600',flex:1 }}>Payroll sync</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Refresh payroll sync status" accessibilityState={{ busy,disabled:busy }} disabled={busy}
        onPress={() => void refresh()} style={{ minHeight:44,minWidth:80,justifyContent:'center',alignItems:'center' }}>
        <Text style={{ color:colors.primary }}>{busy ? 'Loading…' : data ? 'Refresh' : 'View status'}</Text>
      </Pressable>
    </View>
    <TextInput accessibilityLabel="Find payroll delivery by attendance ID" placeholder="Attendance ID (optional)" placeholderTextColor={colors.textSecondary} value={search} onChangeText={setSearch} maxLength={64} editable={!busy} autoCapitalize="none" onSubmitEditing={()=>void refresh()} style={{ color:colors.text,borderWidth:1,borderColor:colors.border,padding:10,minHeight:44,borderRadius:8 }} />
    {error ? <Text accessibilityRole="alert" style={{ color:colors.warning }}>{error}{data ? ' Showing the last result.' : ''}</Text> : null}
    {success ? <Text accessibilityLiveRegion="polite" selectable style={{ color:colors.text }}>{success}</Text> : null}
    {data ? <>
      <Text style={{ color:colors.textSecondary }}>{data.counts.pending || 0} waiting · {data.counts.sending || 0} sending · {(data.counts.uncertain || 0)+(data.counts.rejected || 0)} need review</Text>
      {data.items.length === 0 ? <Text style={{ color:colors.textSecondary }}>No matching deliveries in the last result.</Text> : null}
      {data.items.slice(0,visible).map(item => <View key={item.attendanceId} style={{ gap:3 }}>
        <Text selectable style={{ color:colors.text }}>Account {item.userId} · {item.status === 'uncertain' ? 'Check remote receipt' : item.status === 'delivered' ? 'Delivery acknowledged' : item.status === 'rejected' ? 'Review required' : item.status === 'sending' ? 'Sending' : 'Waiting to send'}</Text>
        <Text selectable style={{ color:colors.textSecondary,fontSize:12 }}>Attendance {item.attendanceId}</Text>
        {item.reason === 'account_identity_conflict_requires_review' ? <Text style={{ color:colors.warning }}>Account identity needs administrator review. Delivery is held.</Text> : null}
        <Pressable disabled={busy} accessibilityRole="button" accessibilityLabel={`Review delivery ${item.attendanceId}`} onPress={()=>void review(item)} style={{ minHeight:44,justifyContent:'center' }}>
          <Text style={{ color:colors.primary }}>{item.status === 'uncertain' ? 'Review delivery' : 'Review history'}</Text>
        </Pressable>
      </View>)}
      {data.items.length > visible ? <Pressable accessibilityRole="button" onPress={()=>setVisible(count=>count+8)} style={{ minHeight:44,justifyContent:'center' }}><Text style={{ color:colors.primary }}>Show more deliveries</Text></Pressable> : null}
      {(data.counts.uncertain || 0) > 0 ? <Text style={{ color:colors.textSecondary }}>Check the attendance ID in the payroll system before resending. An interrupted response does not prove the delivery failed.</Text> : null}
    </> : <Text style={{ color:colors.textSecondary }}>Check queued deliveries and records that need reconciliation.</Text>}
    {selected ? <View style={{ gap:10,borderTopWidth:1,borderColor:colors.border,paddingTop:12 }}>
      <Text selectable style={{ color:colors.text,fontWeight:'600' }}>Review attendance {selected.attendanceId}</Text>
      {history.length ? <Text style={{ color:colors.textSecondary }}>Recent decisions (up to 50)</Text> : null}
      {history.map(item=><Text key={item.requestId} selectable style={{ color:colors.textSecondary }}>{item.action === 'confirm_received' ? 'Receipt confirmed' : 'Retry approved'} · {item.createdAt} · Account {item.actorId}{'\n'}Reference: {item.evidenceReference}{'\n'}{item.reason}</Text>)}
      {selected.status === 'uncertain' ? <>
        <Text style={{ color:colors.textSecondary }}>Check this attendance ID in the payroll system. Retry only after confirming it was not received and will not be processed later.</Text>
        {(['confirm_received','retry_not_received'] as const).map(value=><Pressable key={value} disabled={busy} accessibilityRole="radio" accessibilityState={{ checked:action === value }} onPress={()=>{ setAction(value); setConfirmed(false); }} style={{ minHeight:44,padding:10,borderWidth:action === value ? 2 : 1,borderColor:action === value ? colors.primary : colors.border,borderRadius:8 }}><Text style={{ color:colors.text }}>{action === value ? '● ' : '○ '}{value === 'confirm_received' ? 'Received in payroll' : 'Confirmed not received — retry'}</Text></Pressable>)}
        <TextInput accessibilityLabel="Payroll evidence reference" placeholder="Receipt or support case reference" placeholderTextColor={colors.textSecondary} value={reference} onChangeText={setReference} maxLength={191} editable={!busy} style={{ color:colors.text,borderWidth:1,borderColor:colors.border,padding:10,minHeight:44,borderRadius:8 }} />
        <TextInput accessibilityLabel="Reconciliation reason" placeholder="What did you verify?" placeholderTextColor={colors.textSecondary} value={reason} onChangeText={setReason} maxLength={1000} editable={!busy} multiline style={{ color:colors.text,borderWidth:1,borderColor:colors.border,padding:10,minHeight:60,borderRadius:8 }} />
        <Pressable disabled={busy} accessibilityRole="checkbox" accessibilityState={{ checked:confirmed }} onPress={()=>setConfirmed(value=>!value)} style={{ minHeight:44,justifyContent:'center' }}><Text style={{ color:colors.text }}>{confirmed ? '☑' : '☐'} I verified the selected result in the payroll system.</Text></Pressable>
        <Pressable disabled={busy || !action || !confirmed || reference.trim().length<3 || reason.trim().length<5} accessibilityRole="button" onPress={()=>void save()} style={{ minHeight:44,justifyContent:'center' }}><Text style={{ color:colors.primary }}>{busy ? 'Please wait…' : action === 'retry_not_received' ? 'Queue verified retry' : 'Save receipt confirmation'}</Text></Pressable>
      </> : null}
      <Pressable disabled={busy} accessibilityRole="button" onPress={()=>setSelected(null)} style={{ minHeight:44,justifyContent:'center' }}><Text style={{ color:colors.textSecondary }}>Close review</Text></Pressable>
    </View> : null}
  </View>;
}
