import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { TaskWatch, TaskInbox } from "../dist/watch.js";
test("watch retires finished tasks and aborts in-flight reads", async () => {
  const seen = [];
  let active;
  const started = Promise.withResolvers();
  const watch = new TaskWatch(async (ids, signal) => {
    seen.push(ids);
    if (seen.length === 1)
      return [
        { task_id: "a", status: "completed" },
        { task_id: "b", status: "running" },
      ];
    active = signal;
    started.resolve();
    await wait(1000, undefined, { signal });
    return [];
  }, 1);
  watch.replace(["a", "b"]);
  const timer = setTimeout(() => started.reject(Error("watch timeout")), 2000);
  try {
    await started.promise;
  } finally {
    clearTimeout(timer);
    watch.replace([]);
  }
  assert.deepEqual(seen, [["a", "b"], ["b"]]);
  assert.equal(active.aborted, true);
});
test("inbox deduplicates, strips payloads and flags dropped events", () => {
  const inbox = new TaskInbox();
  const row = { task_id: "t", status: "running", text: "private" };
  assert.equal(inbox.record([row]).length, 1);
  assert.deepEqual(inbox.record([row]), []);
  assert.equal(JSON.stringify(inbox.read(0)).includes("private"), false);
  for (let i = 0; i < 200; i++) inbox.record([{ ...row, status: String(i) }]);
  assert.equal(inbox.read(0).missed, true);
  assert.equal(inbox.read(1).events.length, 200);
  assert.equal(inbox.read(1).missed, false);
  assert.deepEqual(inbox.read(201), { events: [], cursor: 201, missed: false });
});

test("watch surfaces only an MCP request flag without arguments", () => {
  const inbox = new TaskInbox();
  const events = inbox.record(
    ["completed", "failed"].map((status) => ({
      task_id: status,
      status,
      local_request: true,
      arguments: { private: true },
    })),
  );
  assert.equal(events[0].local_request, true);
  assert.equal(events[1].local_request, undefined);
  assert.equal(JSON.stringify(inbox.read(0)).includes("private"), false);
});
test("realtime bursts trigger an early refresh and preserve signals during reads", async () => {
  const done = Promise.withResolvers();
  let calls = 0;
  const watch = new TaskWatch(async () => {
    calls++;
    if (calls === 1) {
      watch.notify();
      watch.notify();
      return [{ task_id: "a", status: "running" }];
    }
    done.resolve();
    return [{ task_id: "a", status: "completed" }];
  });
  const timeout = setTimeout(() => done.reject(Error("missed signal")), 4000);
  try {
    watch.replace(["a"]);
    for (let i = 0; i < 100; i++) watch.notify();
    await done.promise;
    assert.equal(calls, 2);
  } finally {
    clearTimeout(timeout);
    watch.replace([]);
  }
});
test("event wait handles concurrent readers, replay, cancellation, timeout and replacement", async () => {
  const inbox = new TaskInbox();
  const ctl = new AbortController();
  const read = (after = 0, ms = 2000) =>
    inbox.waitForChange(after, ms, ctl.signal);
  const readers = [read(), read()];
  inbox.record([{ task_id: "t", status: "completed", local_request: true }]);
  for (const result of await Promise.all(readers))
    assert.deepEqual(result, await read());
  assert.deepEqual(await read(1, 5), inbox.read(1));
  const pending = read(1);
  inbox.record([]);
  assert.deepEqual(await pending, inbox.read(1));
  const cancelled = read(1);
  ctl.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
});
