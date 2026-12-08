import React,{useEffect,useRef,useState} from 'react';
import {Pressable,Text,TextInput,View} from 'react-native';
import {randomUUID} from 'expo-crypto';
import {useAppTheme} from '@/contexts/ThemeContext';
import {previewUserCredentialRemote,recoverUserCredentialRemote,type CredentialRecoveryPreview} from '@/lib/attendance-api';

/** Mounted per selected employee/session. Passwords never enter persistent storage or logging. */
export function CredentialRecoveryPanel({userId}:{userId:string}) {
  const {colors}=useAppTheme();
  const [preview,setPreview]=useState<CredentialRecoveryPreview|null>(null),[password,setPassword]=useState(''),[reason,setReason]=useState('');
  const [confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  const alive=useRef(true),flight=useRef(false),decision=useRef<string|null>(null),generation=useRef(0);
  useEffect(()=>{generation.current++;alive.current=true;return()=>{alive.current=false;decision.current=null;};},[]);
  const close=()=>{generation.current++;setPreview(null);setPassword('');setReason('');setConfirmed(false);decision.current=null;};
  const run=async(work:()=>Promise<void>)=>{
    if(flight.current)return;flight.current=true;setBusy(true);setMessage('');
    try{await work();}catch(error){if(alive.current)setMessage(error instanceof Error?error.message:'Could not confirm recovery. Retry the same decision.');}
    finally{flight.current=false;if(alive.current)setBusy(false);}
  };
  const load=()=>run(async()=>{const version=generation.current;const result=await previewUserCredentialRemote(userId);
    if(alive.current&&version===generation.current)setPreview(result);
  });
  const save=()=>run(async()=>{
    if(!preview||!confirmed||password.length<12||reason.trim().length<5)return;
    const requestId=decision.current ||= randomUUID();
    const result=await recoverUserCredentialRemote(userId,{requestId,generation:preview.generation,expectedVersion:preview.version,password,reason:reason.trim(),confirmed:true});
    if(!alive.current)return;
    close();setMessage(result.superseded?'A newer password was saved after this recovery. Reload before making another change.':result.replayed?'Recovery was already saved.':'Password saved. Existing sessions were signed out.');
  });
  const field={borderWidth:1,borderColor:colors.border,borderRadius:8,padding:10,minHeight:44,color:colors.text};
  return <View style={{gap:8}}>
    {!preview?<Pressable accessibilityRole="button" disabled={busy} onPress={()=>void load()} style={{minHeight:44,justifyContent:'center'}}><Text style={{color:colors.primary}}>{busy?'Loading account...':'Recover sign-in password'}</Text></Pressable>:<>
      <Text style={{color:colors.text,fontWeight:'600'}}>Recover sign-in: {preview.login}</Text>
      <Text style={{color:colors.textSecondary}}>Account {preview.userId} - {preview.email}. Verify ownership before setting a new password. This signs out the account’s existing sessions.</Text>
      <TextInput accessibilityLabel="New account password" secureTextEntry autoCorrect={false} autoCapitalize="none" value={password} editable={!busy} maxLength={256} onChangeText={value=>{setPassword(value);decision.current=null;}} placeholder="New password - 12+ characters" placeholderTextColor={colors.textSecondary} style={field}/>
      <Text style={{color:colors.textSecondary}}>Use three types: uppercase, lowercase, number or symbol.</Text>
      <TextInput accessibilityLabel="Credential recovery reason" value={reason} editable={!busy} maxLength={1000} onChangeText={value=>{setReason(value);decision.current=null;}} placeholder="Ownership evidence / recovery reason" placeholderTextColor={colors.textSecondary} style={field}/>
      <Pressable accessibilityRole="checkbox" accessibilityState={{checked:confirmed}} disabled={busy} onPress={()=>setConfirmed(value=>!value)} style={{minHeight:44,justifyContent:'center'}}><Text style={{color:colors.text}}>{confirmed?'[x]':'[ ]'} I verified this account’s owner.</Text></Pressable>
      <View style={{flexDirection:'row',gap:24}}>
        <Pressable accessibilityRole="button" disabled={busy||!confirmed||password.length<12||reason.trim().length<5} onPress={()=>void save()} style={{minHeight:44,justifyContent:'center'}}><Text style={{color:colors.primary}}>{busy?'Saving...':'Save new password'}</Text></Pressable>
        <Pressable accessibilityRole="button" disabled={busy} onPress={close} style={{minHeight:44,justifyContent:'center'}}><Text style={{color:colors.textSecondary}}>Cancel</Text></Pressable>
      </View>
    </>}
    {message?<Text accessibilityLiveRegion="polite" style={{color:colors.text}}>{message}</Text>:null}
  </View>;
}
