import {createHash} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import type {Pool,PoolConnection} from 'mysql2/promise';
export const provisioningConnection=new AsyncLocalStorage<PoolConnection>();
/** Serialize same-email creation/retry across API instances without exposing the identifier in lock names. */
export async function withProvisioningLock<T>(pool:Pool,email:string,work:()=>Promise<T>):Promise<T> {
  const parent=provisioningConnection.getStore();
  const connection=parent||await pool.getConnection();
  const key='provision:'+createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0,48);
  let held=false;
  try {
    const [rows]=await connection.query<any[]>('SELECT GET_LOCK(?,5) AS acquired',[key]);
    held=Number(rows[0]?.acquired)===1;
    if(!held) throw Error('Account provisioning is busy. Retry the same request.');
    return await provisioningConnection.run(connection,work);
  } finally {
    if(held) {try {await connection.query('SELECT RELEASE_LOCK(?)',[key]);}catch {connection.destroy();}}
    if(!parent) connection.release();
  }
}
