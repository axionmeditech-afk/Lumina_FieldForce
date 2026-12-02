import assert from 'node:assert/strict';
import test from 'node:test';
import { identityEvidenceHash,resolveIdentityDecisions } from '../server/services/identity-resolution-core';
import { indexIdentityEvidence } from '../server/services/identity-recovery';
import { parseIdentityResolution } from '../server/services/identity-resolution';
const group={ canonical:[{ rowid:51,email:'same@example.test' },{ rowid:52,email:'same@example.test' }],users:[{ id:'old-app',email:'same@example.test' }],requests:[{ id:'req',email:'same@example.test' }] };
test('reviewed aliases link only the selected source and keep same-email current accounts separate',()=>{
  const decisions=[{ source_id:'old-app',canonical_id:'51',email:'same@example.test',evidence_hash:identityEvidenceHash(group) }];
  for(const id of ['51','dolibarr_51','old-app']) assert.deepEqual(new Set(resolveIdentityDecisions(id,group,decisions)?.aliases),new Set(['51','dolibarr_51','old-app']));
  assert.deepEqual(resolveIdentityDecisions('52',group,decisions),{ canonicalId:'52',aliases:['52','dolibarr_52'] });
  assert.equal(resolveIdentityDecisions('access_req',group,decisions),null);
  const bulk=indexIdentityEvidence({ ...group,decisions }); assert.equal(bulk('old-app').canonicalId,'51'); assert.throws(()=>bulk('access_req'),/Ambiguous/);
});
test('changed or removed identity evidence invalidates review instead of leaking aliases to the remaining account',()=>{
  const decisions=[{ source_id:'old-app',canonical_id:'51',email:'same@example.test',evidence_hash:identityEvidenceHash(group) }];
  const changed={ ...group,canonical:[group.canonical[1]],decisions };
  const bulk=indexIdentityEvidence(changed);
  assert.throws(()=>bulk('old-app'),/changed/);
  assert.deepEqual(bulk('52'),{ canonicalId:'52',aliases:['52','dolibarr_52'] });
  assert.throws(()=>indexIdentityEvidence({ ...group,users:[],decisions })('old-app'),/changed/);
  assert.equal(identityEvidenceHash(group),identityEvidenceHash({ ...group,canonical:[...group.canonical].reverse() }));
});
test('identity decisions require current preview, explicit impact confirmation and evidence; numeric owners are protected',()=>{
  const input={ requestId:'review-request-000001',sourceId:'old-app',canonicalId:'51',evidenceHash:identityEvidenceHash(group),expectedDecisionId:null,evidenceReference:'case-1',reason:'Verified account ownership',confirmed:true };
  assert.equal(parseIdentityResolution(input).sourceId,'old-app');
  for(const patch of [{sourceId:'51'},{sourceId:'dolibarr_51'},{confirmed:false},{evidenceHash:''},{canonicalId:'old-other'},{reason:''},{expectedDecisionId:undefined}]) assert.throws(()=>parseIdentityResolution({ ...input,...patch }));
});

test('an alias and its selected account both reject a stale sibling decision',()=>{
  const decisions=[{ source_id:'old-app',canonical_id:'51',email:'same@example.test',evidence_hash:identityEvidenceHash(group) },
    { source_id:'access_req',canonical_id:'51',email:'same@example.test',evidence_hash:'outdated' }];
  for(const id of ['51','old-app','access_req']) assert.throws(()=>resolveIdentityDecisions(id,group,decisions),/changed/);
});

test('a cross-email app/request namespace collision invalidates reviewed proof',()=>{
  const decisions=[{ source_id:'access_req',canonical_id:'51',email:'same@example.test',evidence_hash:identityEvidenceHash(group) }];
  const resolve=indexIdentityEvidence({ ...group,users:[...group.users,{ id:'access_req',email:'other@example.test' }],decisions });
  assert.throws(()=>resolve('access_req'),/changed/);
  assert.throws(()=>resolve('51'),/changed/);
});
