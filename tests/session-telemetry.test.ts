import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionReceiptTime } from '../lib/field-tracking/tracking/session-telemetry';

test('receipt timestamps require matching session ownership and valid structured evidence',()=>{
  const at='2026-12-03T06:00:00.000Z';
  assert.equal(sessionReceiptTime(JSON.stringify({sessionId:'s',at}),'s'),at);
  for(const raw of [null,at,'invalid','null',JSON.stringify({sessionId:'old',at}),JSON.stringify({sessionId:'s',at:'invalid'})]){
    assert.equal(sessionReceiptTime(raw,'s'),null);
  }
});
