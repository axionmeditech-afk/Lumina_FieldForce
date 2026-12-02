import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import * as crypto from "node:crypto";
import * as asyncHooks from "node:async_hooks";
async function runtime() {
  const output = await build({ entryPoints: ["server/services/attendance-lock.ts"], bundle: true, write: false, platform: "node", format: "cjs",
    plugins: [{ name: "isolated-db", setup(b) { b.onResolve({ filter: /^\.\/mysql-state$/ }, () => ({ path: "./mysql-state", external: true })); } }] });
  const module = { exports: {} as any };
  runInNewContext(output.outputFiles[0].text, { module, exports: module.exports, console,
    require: (name: string) => name === "node:crypto" ? crypto : name === "node:async_hooks" ? asyncHooks : { isMySqlStateEnabled: () => false } });
  return module.exports;
}
test("numeric aliases serialize manual/geofence work and a failed operation releases the next waiter", async () => {
  const { withAttendanceLock } = await runtime();
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const order: string[] = [];
  const first = withAttendanceLock("dolibarr_51", async () => { order.push("manual"); await gate; throw Error("failed save"); });
  const failed = assert.rejects(first, /failed save/);
  const second = withAttendanceLock("51", async () => { order.push("geofence"); });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["manual"]);
  finish();
  await Promise.all([failed, second]);
  assert.deepEqual(order, ["manual", "geofence"]);
});
