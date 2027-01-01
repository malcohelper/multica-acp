import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { TaskWatch } from "../dist/watch.js";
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
