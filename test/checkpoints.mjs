import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { PrefixCache, cursorBatch } from "../dist/checkpoints.js";
import { issueMode } from "../dist/issue-mode.js";

test("bounded prefixes are single-use and isolated by session, scope and cursor", () => {
  const cache = new PrefixCache();
  cache.save("s", "a", 10, "partial");
  assert.equal(cache.take("s", "b", 10), undefined);
  assert.equal(cache.take("s", "a", 9), undefined);
  assert.equal(cache.take("other", "a", 10), undefined);
  assert.equal(cache.take("s", "a", 10), "partial");
  assert.equal(cache.take("s", "a", 10), undefined);
  cache.save("s", "a", 10, "x".repeat(131073));
  assert.equal(cache.take("s", "a", 10), undefined);
  for (let i = 0; i < 9; i++) cache.save(String(i), "a", 0, "hi");
  assert.equal(cache.take("0", "a", 0), undefined);
  cache.clear("8");
  assert.equal(cache.take("8", "a", 0), undefined);
});

test("cursor batches persist 20 events at a time plus one tail", () => {
  const saved = [];
  const batch = cursorBatch((seq) => saved.push(seq));
  for (let i = 0; i < 43; i++) batch.advance(i);
  batch.flush();
  batch.flush();
  assert.deepEqual(saved, [19, 39, 42]);
});

test("issue stop flushes the cursor and warm resume reads only new text", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const paths = [];
  let completed = false;
  const api = {
    async get(path, schema) {
      if (path.endsWith("task-runs"))
        return schema.parse([
          {
            id: "r",
            agent_id: "a",
            trigger_comment_id: "c",
            status: completed ? "completed" : "running",
            result: "Hello world",
          },
        ]);
      if (path.endsWith("comments")) return [];
      paths.push(path);
      return schema.parse([
        {
          task_id: "r",
          seq: completed ? 1 : 0,
          type: "text",
          content: completed ? "world" : "Hello ",
        },
      ]);
    },
  };
  const mode = issueMode(db, api, { id: "a", name: "test" });
  db.exec(
    "INSERT INTO issue_mode(session,issue,label,request,comment) VALUES('s','i','I','q','c')",
  );
  const out = [];
  const ctl = new AbortController();
  const ask = (signal) =>
    mode.handle({
      session: "s",
      plain: true,
      content: "/mc resume",
      signal,
      think: () => {},
      say: (chunk) => {
        out.push(chunk);
        if (!completed) ctl.abort();
      },
    });
  await assert.rejects(ask(ctl.signal), { name: "AbortError" });
  assert.equal(mode.read("s").seq, 0);
  completed = true;
  await ask(new AbortController().signal);
  assert.deepEqual(paths, ["tasks/r/messages", "tasks/r/messages?since=0"]);
  assert.deepEqual(out, ["Hello ", "world"]);
});

test(
  "issue watcher coalesces a burst and retains completion during HTTP reads",
  { timeout: 2000 },
  async (t) => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    let watcher,
      reads = 0,
      unwatch = 0;
    const realtime = {
      ensureConnected: async () => true,
      status: () => "connected",
      watch(id, w) {
        watcher = w;
        return () => unwatch++;
      },
    };
    const api = {
      async get(path, schema) {
        if (path.endsWith("task-runs"))
          return schema.parse([
            {
              id: "r",
              agent_id: "a",
              trigger_comment_id: "c",
              status: reads === 2 ? "completed" : "running",
              result: "done",
            },
          ]);
        if (path.endsWith("comments")) return [];
        if (++reads === 1)
          for (let i = 0; i < 50; i++) watcher.onEvent({ seq: i });
        else if (reads === 2) watcher.onSignal("done");
        return [];
      },
    };
    const mode = issueMode(db, api, { id: "a", name: "test" }, realtime);
    db.exec(
      "INSERT INTO issue_mode(session,issue,label,request,comment) VALUES('s','i','I','q','c')",
    );
    const out = [];
    await mode.handle({
      session: "s",
      plain: true,
      content: "/mc resume",
      signal: new AbortController().signal,
      think: () => {},
      say: (chunk) => out.push(chunk),
    });
    assert.deepEqual(out, ["done"]);
    assert.equal(reads, 3);
    assert.equal(unwatch, 1);
  },
);
