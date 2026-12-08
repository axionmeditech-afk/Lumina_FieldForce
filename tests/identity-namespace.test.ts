import assert from 'node:assert/strict';
import test from 'node:test';
import { indexIdentityEvidence, recoverAccountIdentity } from '../server/services/identity-recovery';
import {identityEvidenceHash,type IdentityDecision} from '../server/services/identity-resolution-core';

// Interpret the actual resolver's SQL predicates, including cross-namespace IN lookups.
function fixture(users: {id:string;email:string}[], requests: {id:string;email:string}[], decisions:IdentityDecision[]=[]) {
  const evidence = { canonical: [{rowid:51,email:'a@example.test'},{rowid:52,email:'b@example.test'}], users, requests,decisions };
  const db = {query:async(sql:string, params:string[])=> {
    if (sql.includes('lff_identity_resolutions')) return [decisions.filter(row=>params.includes(row.source_id)||params.includes(row.canonical_id)||params.includes(row.email||''))];
    const rows = sql.includes('nmy5_user') ? evidence.canonical : sql.includes('lff_users') ? users : requests;
    return [rows.filter((row:any)=>sql.includes('LOWER(TRIM(email))')
      ? row.email.trim().toLowerCase()===params[0]
      : params.some(value=>value.toLowerCase()===String(row.rowid ?? row.id).toLowerCase()))];
  }} as any;
  return {single:(id:string)=>recoverAccountIdentity(db,id),bulk:indexIdentityEvidence(evidence)};
}

test('unreviewed app/request ID collision rejects both owners and the ambiguous alias',async()=>{
  const f=fixture([{id:'access_req',email:'b@example.test'}],[{id:'req',email:'a@example.test'}]);
  for(const id of ['51','52','access_req']) {
    await assert.rejects(f.single(id),/conflict/i);
    assert.throws(()=>f.bulk(id),/conflict/i);
  }
});

test('a reviewed alias cannot bypass a newly occupied numeric namespace',async()=>{
  const group={canonical:[{rowid:51,email:'a@example.test'}],users:[{id:'old-app',email:'a@example.test'}],requests:[]};
  const decision={source_id:'old-app',canonical_id:'51',email:'a@example.test',evidence_hash:identityEvidenceHash(group)};
  const f=fixture([...group.users,{id:'dolibarr_51',email:'b@example.test'}],[],[decision]);
  for(const id of ['51','old-app']) {
    await assert.rejects(f.single(id),/conflict/i);assert.throws(()=>f.bulk(id),/conflict/i);
  }
});

test('numeric and prefixed app aliases cannot silently attach another email to a current owner',async()=>{
  for(const id of ['51','dolibarr_51','DOLIBARR_51']) {
    const f=fixture([{id,email:'b@example.test'}],[]);
    for(const source of ['51','dolibarr_51','52']) {
      await assert.rejects(f.single(source),/conflict/i);
      assert.throws(()=>f.bulk(source),/conflict/i);
    }
  }
});

test('approved access-prefixed app identity survives a missing request; matching namespace copies remain valid',async()=>{
  for(const requests of [[],[{id:'req',email:'a@example.test'}]]) {
    const f=fixture([{id:'access_req',email:'a@example.test'}],requests);
    for(const resolve of [f.single,async(id:string)=>f.bulk(id)]) {
      const result=await resolve('access_req');assert.equal(result.canonicalId,'51');
      assert.deepEqual(new Set(result.aliases),new Set(['51','dolibarr_51','access_req']));
    }
  }
});
