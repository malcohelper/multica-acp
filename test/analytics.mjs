import test from "node:test";
import assert from "node:assert/strict";
import { usagePage } from "../dist/analytics.js";
test("usage limits concurrency and distinguishes zero, absent and offline reports", async () => {
  let active = 0,
    peak = 0;
  const api = {
    get: async (path) => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setImmediate(r));
      active--;
      if (path === "tasks/t0/usage") throw Error("offline");
      return {
        usage:
          path === "tasks/t1/usage"
            ? []
            : [
                {
                  model: "m",
                  input_tokens: 0,
                  output_tokens: 0,
                  cache_read_tokens: 2,
                  cache_write_tokens: 0,
                },
              ],
      };
    },
  };
  const tasks = Array.from({ length: 8 }, (_, i) => ({
    agent_id: String(i % 2),
    task_id: "t" + i,
  }));
  const signal = new AbortController().signal;
  const result = await usagePage(api, tasks, signal);
  assert.equal(peak, 3);
  assert.equal(result.by_model[0].cache_read_tokens, 12);
  assert.equal(result.by_agent.length, 2);
  assert.deepEqual(
    result.tasks.slice(0, 3).map((t) => t.status),
    ["unavailable", "unreported", "reported"],
  );
  assert.equal(
    (await usagePage(api, tasks.slice(0, 2), signal)).page_totals,
    null,
  );
  await assert.rejects(usagePage(api, tasks, AbortSignal.abort()), {
    name: "AbortError",
  });
});
