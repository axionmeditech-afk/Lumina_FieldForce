import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolConnection} from 'mysql2/promise';
import {assertCredentialEmailOwner} from './auth-identity';
import {IdentityRecoveryError} from './identity-recovery';

const ready=new WeakMap<Pool,Promise<void>>();
export function accountGeneration(row:any):string {
  const created=row.datec instanceof Date ? row.datec.toISOString() : String(row.datec||'legacy-unknown');
  return createHash('sha256').update(`${row.rowid}\0${created}`).digest('hex');
}
export async function ensureAccountCredentialTables(pool:Pool):Promise<void> {
  if(!ready.has(pool)) ready.set(pool,(async()=>{
    await pool.execute(`CREATE TABLE IF NOT EXISTS lff_account_credentials (
      user_id VARCHAR(64) PRIMARY KEY,password_hash VARCHAR(512) NOT NULL,version VARCHAR(64) NOT NULL,
      account_generation CHAR(64) NOT NULL,source VARCHAR(32) NOT NULL,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.execute(`CREATE TABLE IF NOT EXISTS lff_credential_audit (
      request_id VARCHAR(64) PRIMARY KEY,user_id VARCHAR(64) NOT NULL,actor_id VARCHAR(64) NOT NULL,
      action VARCHAR(32) NOT NULL,reason VARCHAR(1000) NOT NULL,request_digest CHAR(64) NULL,
      credential_version VARCHAR(64) NOT NULL,created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY idx_credential_audit_user(user_id,created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  })().catch(error=>{ready.delete(pool);throw error;}));
  await ready.get(pool);
}

/** Caller owns the account row lock and transaction. Never writes an email-keyed secret. */
export async function writeAccountCredential(conn:PoolConnection,row:any,passwordHash:string,source:string):Promise<string> {
  if(!/^scrypt\$v=1\$[A-Za-z0-9_-]{22,86}\$[A-Za-z0-9_-]{86}$/.test(passwordHash)) throw Error('A secure password hash is required.');
  const version=randomUUID();
  await conn.execute(`INSERT INTO lff_account_credentials(user_id,password_hash,version,account_generation,source)
    VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE password_hash=VALUES(password_hash),version=VALUES(version),
    account_generation=VALUES(account_generation),source=VALUES(source),updated_at=NOW(3)`,
  [String(row.rowid),passwordHash,version,accountGeneration(row),source]);
  return version;
}

export async function verifyAccountPassword(pool:Pool,id:string,password:string,
  verify:(hash:string,password:string)=>boolean,hash:(password:string)=>string,expectedGeneration?:string):Promise<string|null> {
  await ensureAccountCredentialTables(pool);
  const conn=await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [accounts]=await conn.query<any[]>('SELECT rowid,email,login,datec,statut,pass_crypted,pass FROM nmy5_user WHERE rowid=? FOR UPDATE',[id]);
    const row=accounts[0];
    if(!row || Number(row.statut)!==1) {await conn.rollback();return null;}
    const generation=accountGeneration(row);
    if(expectedGeneration && expectedGeneration!==generation) throw new IdentityRecoveryError('Account generation changed. Sign in again.');
    const [owned]=await conn.query<any[]>('SELECT * FROM lff_account_credentials WHERE user_id=? FOR UPDATE',[id]);
    if(owned[0]) {
      if(owned[0].account_generation!==generation) throw new IdentityRecoveryError('Account credential ownership needs administrator review.');
      const valid=verify(owned[0].password_hash,password);
      await conn.commit();return valid?String(owned[0].version):null;
    }
    const email=String(row.email||`${row.login}@dolibarr.local`).trim().toLowerCase();
    await assertCredentialEmailOwner(conn,id,email,true);
    const [legacy]=await conn.query<any[]>('SELECT password_hash FROM lff_auth_credentials WHERE email=? FOR UPDATE',[email]);
    const stored=legacy.length ? String(legacy[0].password_hash||'') : String(row.pass_crypted||'');
    const valid=stored ? verify(stored,password) : !legacy.length && row.pass ? String(row.pass)===password : false;
    if(!valid) {await conn.rollback();return null;}
    const version=await writeAccountCredential(conn,row,hash(password),'verified_migration');
    await conn.execute(`INSERT INTO lff_credential_audit(request_id,user_id,actor_id,action,reason,credential_version)
      VALUES (?,?,?,'migrated','Verified unique legacy credential ownership',?)`,[randomUUID(),id,id,version]);
    await conn.commit();return version;
  }catch(error){await conn.rollback();throw error;}finally{conn.release();}
}

export async function assertCredentialVersion(conn:Pick<PoolConnection,'query'>,id:string,version:string):Promise<void> {
  const [rows]=await conn.query<any[]>('SELECT version FROM lff_account_credentials WHERE user_id=?',[id]);
  if(rows[0]?.version!==version) throw new IdentityRecoveryError('Sign-in credentials changed. Enter the current password and retry.');
}
