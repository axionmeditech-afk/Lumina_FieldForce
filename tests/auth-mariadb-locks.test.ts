import assert from 'node:assert/strict';
import test from 'node:test';
import {assertCredentialEmailOwner} from '../server/services/auth-identity';
import {verifyAccountPassword} from '../server/services/account-credentials';

test('legacy login uses MariaDB-compatible shared ownership lock and commits only verified credentials',async()=>{
 let correct=true,duplicate=false,writes=0,commits=0,rollbacks=0;
 const queries:string[]=[];
 const conn={
  beginTransaction:async()=>{},release:()=>{},commit:async()=>{commits++;},rollback:async()=>{rollbacks++;},
  execute:async()=>{writes++;return [{}];},
  query:async(sql:string)=>{
   queries.push(sql);
   if(sql.includes('FOR SHARE'))throw Object.assign(Error('MariaDB syntax'),{code:'ER_PARSE_ERROR'});
   if(sql.includes('LOWER(TRIM(email))')){assert(sql.endsWith('LOCK IN SHARE MODE'));return [duplicate?[{rowid:51},{rowid:52}]:[{rowid:51}]];}
   if(sql.includes('FROM nmy5_user'))return [[{rowid:51,statut:1,email:'fixture@test',login:'fixture',datec:'2026-01-01'}]];
   if(sql.includes('FROM lff_account_credentials'))return [[]];
   if(sql.includes('FROM lff_auth_credentials'))return [[{password_hash:'legacy-fixture'}]];
   throw Error('Unexpected query');
  },
 };
 const pool={execute:async()=>[{}],getConnection:async()=>conn} as any;
 const hash=()=> 'scrypt$v=1$'+'a'.repeat(22)+'$'+'b'.repeat(86);
 assert(await verifyAccountPassword(pool,'51','fixture',()=>correct,hash));
 assert.equal(writes,2);assert.equal(commits,1);
 correct=false;assert.equal(await verifyAccountPassword(pool,'51','wrong',()=>correct,hash),null);
 assert.equal(writes,2);assert.equal(rollbacks,1);
 duplicate=true;await assert.rejects(verifyAccountPassword(pool,'51','fixture',()=>true,hash),/ownership/);
 assert.equal(writes,2);assert.equal(rollbacks,2);
 assert(queries.some(sql=>sql.endsWith('LOCK IN SHARE MODE')));
});

test('unlocked ownership preview remains a read without a row lock',async()=>{
 const db={query:async(sql:string)=>{assert(!sql.includes('LOCK IN SHARE MODE'));return [[{rowid:51}]];}} as any;
 await assertCredentialEmailOwner(db,'51','fixture@test');
});
