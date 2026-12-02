import React,{ useEffect,useRef,useState } from 'react';
import { Pressable,Text,TextInput,View } from 'react-native';
import * as Crypto from 'expo-crypto';
import { useAppTheme } from '@/contexts/ThemeContext';
import { getPushReceiptStatusRemote,previewIdentityResolutionRemote,saveIdentityResolutionRemote,type IdentityResolutionPreview } from '@/lib/attendance-api';

export function AccountRecoveryPanel() {
  const { colors }=useAppTheme();
  const [open,setOpen]=useState(false),[source,setSource]=useState(''),[target,setTarget]=useState('');
  const [preview,setPreview]=useState<IdentityResolutionPreview|null>(null),[reference,setReference]=useState(''),[reason,setReason]=useState('');
  const [confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
  const [receipts,setReceipts]=useState<{ counts:Record<string,number>;windowDays:number }|null>(null);
  const alive=useRef(true),flight=useRef(false),decision=useRef<{ key:string;id:string }|null>(null);
  useEffect(()=>{ alive.current=true; return ()=>{ alive.current=false; }; },[]);
  const run=async(work:()=>Promise<void>)=>{
    if(flight.current) return; flight.current=true; setBusy(true); setError('');
    try { await work(); } catch(failure){ if(alive.current) setError(failure instanceof Error ? failure.message : 'Could not complete this request.'); }
    finally { flight.current=false; if(alive.current) setBusy(false); }
  };
  const inspect=()=>run(async()=>{
    const next=await previewIdentityResolutionRemote(source.trim());
    if(alive.current){ setPreview(next); setTarget(''); setConfirmed(false); setMessage(''); }
  });
  const save=()=>run(async()=>{
    if(!preview || !target || !confirmed || reference.trim().length<3 || reason.trim().length<5) return;
    const key=JSON.stringify([preview.sourceId,target,preview.evidenceHash,preview.current?.decisionId,reference.trim(),reason.trim()]);
    if(decision.current?.key!==key) decision.current={ key,id:Crypto.randomUUID() };
    const result=await saveIdentityResolutionRemote({ requestId:decision.current.id,sourceId:preview.sourceId,canonicalId:target,evidenceHash:preview.evidenceHash,
      expectedDecisionId:preview.current?.decisionId || null,evidenceReference:reference.trim(),reason:reason.trim(),confirmed:true });
    if(!alive.current) return;
    setMessage(`Identity decision saved for account ${result.canonicalId}. Refresh Account & Access and tracking to load the reviewed identity.`); setPreview(null); setConfirmed(false);
  });
  const refreshReceipts=()=>run(async()=>{ const next=await getPushReceiptStatusRemote(); if(alive.current) setReceipts(next); });
  const inputStyle={ color:colors.text,borderColor:colors.border,borderWidth:1,borderRadius:8,padding:10,minHeight:44 };
  return <View style={{ gap:8,marginVertical:12 }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded:open }} onPress={()=>setOpen(value=>!value)} style={{ minHeight:44,justifyContent:'center' }}>
      <Text style={{ color:colors.primary }}>Account recovery and notification status {open ? '▴' : '▾'}</Text>
    </Pressable>
    {open ? <View style={{ gap:10,padding:12,borderWidth:1,borderColor:colors.border,borderRadius:10 }}>
      <Text style={{ color:colors.text,fontWeight:'600' }}>Resolve historical identity</Text>
      <Text style={{ color:colors.textSecondary }}>Enter an approved app ID or access-request ID. Current account IDs cannot be reassigned here.</Text>
      <TextInput accessibilityLabel="Historical identity ID" value={source} onChangeText={value=>{ setSource(value); setPreview(null); setConfirmed(false); }} editable={!busy} maxLength={64} autoCapitalize="none" placeholder="Historical ID" placeholderTextColor={colors.textSecondary} style={inputStyle}/>
      <Pressable accessibilityRole="button" disabled={busy || !source.trim()} onPress={()=>void inspect()} style={{ minHeight:44,justifyContent:'center' }}><Text style={{ color:colors.primary }}>Load evidence</Text></Pressable>
      {preview ? <>
        <Text selectable style={{ color:colors.text }}>{preview.sourceId} · {preview.email}</Text>
        {preview.current ? <Text style={{ color:colors.textSecondary }}>Previous decision: account {preview.current.canonicalId}{preview.current.evidenceHash!==preview.evidenceHash ? ' · evidence changed' : ''}</Text> : null}
        <Text style={{ color:colors.textSecondary }}>Select the account whose ownership you verified. Historical attendance, routes and policies under this ID will be associated with that account for reads. Original records remain intact.</Text>
        {preview.candidates.map(candidate=><Pressable key={candidate.id} accessibilityRole="radio" accessibilityState={{ checked:target===candidate.id }} disabled={busy} onPress={()=>{ setTarget(candidate.id); setConfirmed(false); }} style={{ ...inputStyle,borderWidth:target===candidate.id ? 2 : 1,borderColor:target===candidate.id ? colors.primary : colors.border }}><Text style={{ color:colors.text }}>{target===candidate.id ? '●' : '○'} Account {candidate.id} · {candidate.email}</Text></Pressable>)}
        <TextInput accessibilityLabel="Identity evidence reference" value={reference} onChangeText={setReference} editable={!busy} maxLength={191} placeholder="Evidence or case reference" placeholderTextColor={colors.textSecondary} style={inputStyle}/>
        <TextInput accessibilityLabel="Identity decision reason" value={reason} onChangeText={setReason} editable={!busy} maxLength={1000} multiline placeholder="How was ownership verified?" placeholderTextColor={colors.textSecondary} style={inputStyle}/>
        <Pressable accessibilityRole="checkbox" accessibilityState={{ checked:confirmed }} disabled={busy} onPress={()=>setConfirmed(value=>!value)} style={{ minHeight:44,justifyContent:'center' }}><Text style={{ color:colors.text }}>{confirmed ? '☑' : '☐'} I verified ownership and reviewed the historical-data impact.</Text></Pressable>
        <Pressable accessibilityRole="button" disabled={busy || !target || !confirmed || reference.trim().length<3 || reason.trim().length<5} onPress={()=>void save()} style={{ minHeight:44,justifyContent:'center' }}><Text style={{ color:colors.primary }}>Save identity decision</Text></Pressable>
        {preview.history.length ? <Text style={{ color:colors.textSecondary }}>Recent decisions (up to 20)</Text> : null}
        {preview.history.map(row=><Text key={row.requestId} selectable style={{ color:colors.textSecondary }}>Account {row.canonicalId} · {row.createdAt} · Reviewer {row.actorId}{'\n'}{row.evidenceReference}: {row.reason}</Text>)}
      </> : null}
      <Text style={{ color:colors.text,fontWeight:'600' }}>Push receipt status</Text>
      <Pressable accessibilityRole="button" disabled={busy} onPress={()=>void refreshReceipts()} style={{ minHeight:44,justifyContent:'center' }}><Text style={{ color:colors.primary }}>{busy ? 'Please wait…' : 'Refresh receipt status'}</Text></Pressable>
      {receipts ? <Text style={{ color:colors.textSecondary }}>Last {receipts.windowDays} days: {receipts.counts.provider_accepted || 0} provider handoffs · {(receipts.counts.ticket_rejected || 0)+(receipts.counts.provider_rejected || 0)} rejected · {(receipts.counts.pending || 0)+(receipts.counts.checking || 0)} awaiting receipts · {receipts.counts.unconfirmed || 0} unconfirmed</Text> : null}
      <Text style={{ color:colors.textSecondary }}>Provider handoff does not confirm the employee received or read the alert.</Text>
      {error ? <Text accessibilityRole="alert" style={{ color:colors.warning }}>{error}</Text> : null}
      {message ? <Text accessibilityLiveRegion="polite" style={{ color:colors.text }}>{message}</Text> : null}
    </View> : null}
  </View>;
}
