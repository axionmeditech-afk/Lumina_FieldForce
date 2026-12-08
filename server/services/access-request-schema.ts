import type {Pool} from 'mysql2/promise';
/** Additive, idempotent MySQL migration; no approval data is rewritten. */
export async function ensureAccessRequestColumns(pool:Pool):Promise<void> {
  for(const [column,definition] of [['assigned_stockist_id','VARCHAR(64) NULL'],['assigned_stockist_name','VARCHAR(191) NULL'],['password_hash','VARCHAR(512) NULL']]) {
    const [rows]=await pool.query<any[]>('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',['lff_access_requests',column]);
    if(rows.length) continue;
    try {await pool.execute(`ALTER TABLE lff_access_requests ADD COLUMN ${column} ${definition}`);}
    catch(error) {if((error as {code?:string}).code!=='ER_DUP_FIELDNAME') throw error;}
  }
}
