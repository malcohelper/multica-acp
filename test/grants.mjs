import { test } from "node:test";
import assert from "node:assert/strict";
import { Grants } from "../dist/grants.js";
test("permission clocks expire independently and reads cannot extend them", () => {
  let now = 0;
  const grants = new Grants(() => now);
  const run = {
    thread: "thread",
    agent: "a",
    label: "demo / read",
    step: "execute",
  };
  const share = { ...run, step: "share", chat: "chat" };
  grants.remember(run, "allow_15m");
  grants.remember(share, "allow_1h");
  now = 899999;
  assert.ok(grants.has(run));
  assert.ok(!grants.has({ ...share, chat: "different" }));
  now++;
  assert.ok(!grants.has(run));
  assert.equal(grants.list("thread").length, 1);
  now = 3600000;
  assert.deepEqual(grants.list("thread"), []);
  grants.remember(run, "allow_thread");
  now *= 100;
  assert.ok(grants.has(run));
  assert.equal(grants.list("thread")[0].expires_at, null);
  assert.throws(() => grants.remember(run, "deny"));
});
