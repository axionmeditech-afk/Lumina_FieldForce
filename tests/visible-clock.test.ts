import assert from 'node:assert/strict';
import test from 'node:test';
import { screenHarness } from './helpers/screen-harness';

test('tracking display clock has one timer in foreground and none when hidden, backgrounded or disposed', () => {
  const h = screenHarness('lib/use-visible-clock.ts', 'useVisibleClock', '  return now;', 'now');
  h.render(); h.effects(); assert.equal(h.intervals.size, 1);
  h.background('background'); assert.equal(h.intervals.size, 0);
  h.background('active'); assert.equal(h.intervals.size, 1);
  h.background('active'); assert.equal(h.intervals.size, 1, 'Repeated active notifications must not duplicate timers');
  h.focus(false); h.render(); h.effects(); assert.equal(h.intervals.size, 0);
  h.background('active'); assert.equal(h.intervals.size, 0);
  h.focus(true); h.render(); h.effects(); assert.equal(h.intervals.size, 1);
  h.dispose(); assert.equal(h.intervals.size, 0);
});
