import assert from "node:assert/strict";
import test from "node:test";
import { startVisiblePolling } from "../lib/field-tracking/admin/visible-polling";
test("background admin polling does no requests and foreground resume refreshes immediately", () => {
  let active = false, requests = 0, removed = false, cleared = false;
  let tick!: () => void, resume!: () => void;
  const stop = startVisiblePolling({
    active: () => active, refresh: () => { requests++; },
    interval: (fn, ms) => { tick = fn; assert.equal(ms, 15000); return 1; },
    clear: () => { cleared = true; },
    subscribe: (fn) => { resume = fn; return () => { removed = true; }; },
  }, 15000);
  for (let i = 0; i < 240; i++) tick();
  assert.equal(requests, 0);
  active = true; resume(); tick();
  assert.equal(requests, 2);
  stop();
  assert.equal(removed && cleared, true);
});
