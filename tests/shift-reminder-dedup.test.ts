import assert from 'node:assert/strict';
import test from 'node:test';
import { createReminderGate, shiftReminderKey } from '../lib/shift-reminder-key';
test('simultaneous server/local reminders show once, survive reload and stay owner-scoped', async () => {
  let saved: string | null = null; let owner: string | null = 'dolibarr_51';
  const deps = { owner: async () => owner, read: async () => saved, write: async (v: string) => { saved = v; } };
  const data = { userId: '51', companyId: 'office', reminderKey: shiftReminderKey('51', 'office', '2026-12-01', 'checkout_reminder') };
  const gate = createReminderGate(deps);
  assert.deepEqual(await Promise.all([gate(data), gate(data)]), [true, false]);
  assert.equal(await createReminderGate(deps)(data), false);
  owner = '52'; assert.equal(await gate(data), false);
  owner = null; assert.equal(await gate(data), false);
});
test('dedupe is bounded and storage failure does not silently drop attendance reminders', async () => {
  let saved = '[]'; let fail = false;
  const gate = createReminderGate({ owner: async () => '51', read: async () => saved,
    write: async (v) => { if (fail) throw Error('storage'); saved = v; } });
  for (let i = 0; i < 100; i++) {
    await gate({ userId: '51', companyId: 'office' + i, reminderKey: shiftReminderKey('51', 'office' + i, '2026-12-01', 'checkin_reminder') });
  }
  assert.equal(JSON.parse(saved).length, 64);
  fail = true;
  assert.equal(await gate({ userId: '51', companyId: 'new', reminderKey: shiftReminderKey('51', 'new', '2026-12-01', 'checkin_reminder') }), true);
});

test('expired and malformed reminder windows are suppressed without consuming the valid reminder key',async()=>{
  let stored='[]',writes=0;
  const now=Date.parse('2026-12-02T10:00:00Z');
  const gate=createReminderGate({ owner:async()=>'51',read:async()=>stored,write:async(value)=>{ writes++; stored=value; },now:()=>now });
  const data={ userId:'51',companyId:'office',reminderKey:shiftReminderKey('51','office','2026-12-02','checkout_reminder') };
  for (const expiresAt of ['bad','2026-12-02T09:59:00Z','2026-12-02T10:00:00Z']) assert.equal(await gate({ ...data,expiresAt }),false);
  assert.equal(writes,0); assert.equal(await gate({ ...data,expiresAt:'2026-12-02T10:01:00Z' }),true);
  assert.equal(writes,1);
});
