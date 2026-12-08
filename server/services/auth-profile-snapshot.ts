import {AsyncLocalStorage} from 'node:async_hooks';
import type {Pool,PoolConnection} from 'mysql2/promise';
export const authProfileConnection=new AsyncLocalStorage<PoolConnection>();
/** Role and workspace decisions must come from one committed version of Save Access. */
export async function withAuthProfileSnapshot<T>(pool:Pool,work:()=>Promise<T>):Promise<T> {
  const connection=await pool.getConnection();
  try {
    await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await connection.beginTransaction();
    const result=await authProfileConnection.run(connection,work);
    await connection.commit();return result;
  } catch(error) {await connection.rollback();throw error;}
  finally {connection.release();}
}
