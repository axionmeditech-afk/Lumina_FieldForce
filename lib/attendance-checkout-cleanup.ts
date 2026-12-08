import AsyncStorage from '@react-native-async-storage/async-storage';
import {getCurrentUser} from '@/lib/storage';
const KEY='@attendance_pending_field_stop_v1';
type PendingStop={userId:string;attendanceId:string};
let mutations:Promise<unknown>=Promise.resolve();
let draining:Promise<void>|null=null;
async function read():Promise<PendingStop[]>{
 const raw=await AsyncStorage.getItem(KEY);if(!raw)return [];
 const parsed=JSON.parse(raw),items=Array.isArray(parsed)?parsed:[parsed];
 if(items.some(item=>!item||typeof item.userId!=='string'||!item.userId||typeof item.attendanceId!=='string'||!item.attendanceId))throw Error('Checkout cleanup storage needs recovery.');
 return items;
}
function mutate(update:(items:PendingStop[])=>PendingStop[]):Promise<void>{
 const operation=mutations.then(async()=>{const items=update(await read());if(items.length)await AsyncStorage.setItem(KEY,JSON.stringify(items));else await AsyncStorage.removeItem(KEY);});
 mutations=operation.catch(()=>undefined);return operation;
}
/** Persist before returning a confirmed checkout, including manual/foreground exits. */
export function rememberConfirmedCheckout(userId:string,attendanceId:string):Promise<void>{
 return mutate(items=>items.some(item=>item.userId===userId&&item.attendanceId===attendanceId)?items:[...items,{userId,attendanceId}]);
}
/** Call only outside the attendance event lock: tracker cleanup hands back its watchdog. */
export function retryConfirmedCheckoutCleanup():Promise<void>{
 if(draining)return draining;
 draining=(async()=>{
  await mutations;const owner=(await getCurrentUser())?.id;if(!owner)return;
  for(const pending of await read()){
   if(pending.userId!==owner)continue;
   if((await getCurrentUser())?.id!==owner)return;
   const {stopFieldTrackingForCheckOut}=await import('./field-tracking/attendance-lifecycle');
   await stopFieldTrackingForCheckOut(owner,pending.attendanceId);
   await mutate(items=>items.filter(item=>item.userId!==owner||item.attendanceId!==pending.attendanceId));
  }
 })().finally(()=>{draining=null;});return draining;
}
