import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const home = mkdtempSync(join(tmpdir(), "mc-registry-"));
process.env.MULTICA_ACP_HOME = home;
const { TaskRegistry } = await import("../dist/tasks.js");
after(() => rmSync(home, { recursive: true, force: true }));
const signal = new AbortController().signal;
const config = (workspace) => ({
  server: "https://example.invalid",
  workspace,
  token: "test-only",
});
const list = { limit: 20, offset: 0 };

test("preserves mappings created by the first 0.10.0 build and keeps credentials isolated", (t) => {
  const c = config("migration");
  const scope = createHash("sha256")
    .update(JSON.stringify([c.server, c.workspace, c.token]))
    .digest("hex");
  const db = new DatabaseSync(join(home, "mcp.sqlite"));
  db.exec(
    "CREATE TABLE tasks(scope TEXT,task TEXT,agent TEXT,chat TEXT,PRIMARY KEY(scope,task))",
  );
  db.prepare("INSERT INTO tasks VALUES(?,?,?,?)").run(
    scope,
    "old",
    "a",
    "chat",
  );
  db.close();
  const registry = new TaskRegistry({ c });
  t.after(() => registry.close());
  const [row] = registry.list({ ...list, status: "active" }).tasks;
  assert.equal(row.task_id, "old");
  assert.equal(row.status, "unknown");
  assert.equal(row.tracked_at, null);
  assert.equal(registry.lookup("old").chat, "chat");
  const isolated = new TaskRegistry({ c: { ...c, token: "other" } });
  t.after(() => isolated.close());
  assert.deepEqual(isolated.list(list).tasks, []);
  assert.throws(() => isolated.lookup("old"), /Unknown/);
});

test("a second connection cannot race a reserved request, and a failed create releases it", async (t) => {
  let creates = 0,
    sends = 0;
  const api = {
    c: config("race"),
    async create() {
      creates++;
      if (creates === 1) throw Error("before send");
      return { id: "chat" };
    },
    async send() {
      sends++;
      return { task_id: "id", message_id: "m" };
    },
  };
  const a = new TaskRegistry(api),
    b = new TaskRegistry(api);
  t.after(() => {
    a.close();
    b.close();
  });
  const options = { request_id: "same" };
  await assert.rejects(a.send("a", "body", signal, options), /before send/);
  const one = a.send("a", "body", signal, options);
  const two = b.send("a", "body", signal, options);
  await assert.rejects(two, /in progress/);
  assert.equal((await one).task_id, "id");
  assert.equal((await b.send("a", "body", signal, options)).replayed, true);
  assert.equal(creates, 2);
  assert.equal(sends, 1);
});

test("batch bounds concurrency, isolates errors and preserves queue details if history fails", async (t) => {
  let active = 0,
    peak = 0,
    histories = 0;
  const api = {
    c: config("batch"),
    async pending(chat) {
      peak = Math.max(peak, ++active);
      await sleep(5);
      active--;
      if (chat === "offline") throw Error("offline");
      if (chat === "shared")
        return {
          task_id: "running",
          status: "running",
          queued_tasks: [{ task_id: "queued" }],
        };
      return {};
    },
    async history(chat) {
      histories++;
      if (chat === "shared") throw Error("history unavailable");
      return [{ task_id: chat, role: "assistant", content: "ok" }];
    },
  };
  const registry = new TaskRegistry(api);
  t.after(() => registry.close());
  const ids = [
    "one",
    "two",
    "three",
    "four",
    "offline",
    "running",
    "queued",
    "earlier",
    "another",
  ];
  ids.forEach((task, i) =>
    registry.track({
      task,
      agent: "a",
      chat: i >= 5 ? "shared" : task,
      group_id: null,
    }),
  );
  const result = await registry.batch(ids, signal);
  assert.equal(peak, 3);
  assert.equal(histories, 5);
  assert.deepEqual(
    result.map((t) => t.status),
    [
      "completed",
      "completed",
      "completed",
      "completed",
      "unavailable",
      "running",
      "queued",
      "unavailable",
      "unavailable",
    ],
  );
  assert.equal(result[6].position, 2);
  assert.equal(
    registry.list({ ...list, source: "acp", status: "active" }).tasks.length,
    5,
  );
  await assert.rejects(registry.batch(ids, AbortSignal.abort()), {
    name: "AbortError",
  });
});

test("twenty tasks scan a shared history once and ignore unrelated messages", async (t) => {
  let reads = 0;
  const ids = Array.from({ length: 20 }, (_, i) => "task-" + i);
  const history = Array.from({ length: 2000 }, (_, i) => ({
    get task_id() {
      reads++;
      return ids[i % 20];
    },
    role: i % 20 === 0 ? "user" : "assistant",
    failure_reason: i === 19 ? "failed" : null,
    content: String(i),
  }));
  const registry = new TaskRegistry({
    c: config("scan"),
    pending: async () => ({}),
    history: async () => history,
  });
  t.after(() => registry.close());
  for (const task of ids)
    registry.track({ task, agent: "a", chat: "shared", group_id: null });
  const result = await registry.batch(ids, signal);
  assert.equal(reads, history.length);
  assert.equal(result[0].status, "awaiting_reply");
  assert.equal(result[19].status, "failed");
  assert.ok(result.slice(1, 19).every((row) => row.status === "completed"));
  assert.deepEqual(
    (await registry.inspect(ids[1], signal)).rows
      .slice(0, 2)
      .map((row) => row.content),
    ["1", "21"],
  );
});

test("a cancelled refresh cannot write a late response to the registry", async (t) => {
  const ctl = new AbortController();
  const registry = new TaskRegistry({
    c: config("cancel-refresh"),
    pending: async () => ({}),
    history: async () => {
      ctl.abort();
      return [{ role: "assistant", task_id: "t", content: "late" }];
    },
  });
  t.after(() => registry.close());
  registry.track({ task: "t", agent: "a", chat: "c", group_id: null });
  await assert.rejects(registry.batch(["t"], ctl.signal), {
    name: "AbortError",
  });
  assert.equal(registry.list(list).tasks[0].checked_at, null);
});

test("permission metadata is limited to 200 decisions per thread and login", (t) => {
  const a = new TaskRegistry({ c: config("audit") }),
    b = new TaskRegistry({ c: config("other-audit") });
  t.after(() => {
    a.close();
    b.close();
  });
  for (let i = 0; i < 205; i++)
    a.logPermission("thread", "agent", "tool" + i, "execute", "approve");
  assert.equal(a.permissionLog("thread", 500).length, 200);
  assert.equal(a.permissionLog("thread", 1)[0].label, "tool204");
  assert.deepEqual(b.permissionLog("thread", 1), []);
  assert.deepEqual(a.permissionLog("another", 1), []);
});

test("watch only detects a single successful assistant response without refetching", async (t) => {
  const found = [];
  let calls = 0;
  const ids = ["single", "many", "failed", "empty"];
  const registry = new TaskRegistry({
    c: config("single-watch"),
    pending: async () => ({}),
    history: async () => {
      calls++;
      return ["single", "many", "many", "failed"].map((task_id) => ({
        role: "assistant",
        task_id,
        content: "request",
        failure_reason: task_id === "failed" ? "failed" : null,
      }));
    },
  });
  t.after(() => registry.close());
  for (const task of ids)
    registry.track({ task, agent: "a", chat: "shared", group_id: null });
  await registry.batch(ids, signal, (id, text) => found.push([id, text]));
  assert.equal(calls, 1);
  assert.deepEqual(found, [["single", "request"]]);
});
test("workspace bindings persist, isolate logins and never silently rebind", (t) => {
  const c = config("worktree");
  const open = (token = c.token) => {
    const db = new TaskRegistry({ c: { ...c, token } });
    t.after(() => db.close());
    db.track({ task: "t", agent: "a", chat: "c", group_id: null });
    return db;
  };
  const current = { root: "/project/a", branch: "main", commit: "abc" };
  const db = open();
  assert.equal(db.workspaceBinding("t", "bind", current).head_changed, false);
  assert.equal(
    open("other").workspaceBinding("t", "inspect", current).bound,
    false,
  );
  assert.equal(
    open().workspaceBinding("t", "bind", { ...current, root: "/other/a" })
      .same_worktree,
    false,
  );
  assert.deepEqual(
    db.workspaceBinding("t", "inspect", {
      ...current,
      branch: null,
      commit: "def",
    }),
    {
      bound: true,
      same_worktree: true,
      branch_changed: true,
      head_changed: true,
    },
  );
  db.workspaceBinding("t", "unbind");
  assert.equal(db.workspaceBinding("t", "inspect", current).bound, false);
  assert.throws(() => db.workspaceBinding("missing", "bind", current));
});

test("group status isolates pages, agents and unavailable chats", async (t) => {
  let reads = 0;
  const db = new TaskRegistry({
    c: config("group-status"),
    pending: async () => ({}),
    history: async (chat) => {
      reads++;
      if (chat === "offline") throw Error("offline");
      return [
        { role: "assistant", task_id: "t19", failure_reason: "failed" },
        { role: "assistant", task_id: "t18", content: "private" },
      ];
    },
  });
  t.after(() => db.close());
  for (let i = 0; i < 22; i++)
    db.track({
      task: "t" + i,
      agent: "a" + i,
      group_id: i === 21 ? "other" : "g",
      chat: i === 20 ? "offline" : "shared",
    });
  const first = await db.groupStatus("g", 0, signal);
  assert.equal(first.next_offset, 20);
  assert.equal(first.tasks[0].agent_id, "a20");
  assert.deepEqual(first.page_counts, {
    unavailable: 1,
    failed: 1,
    completed: 1,
    awaiting_reply: 17,
  });
  assert.equal(JSON.stringify(first).includes("private"), false);
  assert.equal(reads, 2);
  const last = await db.groupStatus("g", 20, signal);
  assert.equal(last.next_offset, null);
  assert.deepEqual(last.page_counts, { awaiting_reply: 1 });
  assert.deepEqual((await db.groupStatus("empty", 0, signal)).tasks, []);
  assert.equal(reads, 3);
});

test("dashboard totals span pages and respect filters and login scope", (t) => {
  const c = config("dashboard");
  const db = new TaskRegistry({ c });
  const other = new TaskRegistry({ c: { ...c, token: "other" } });
  t.after(() => {
    db.close();
    other.close();
  });
  for (let i = 0; i < 22; i++)
    db.track({
      task: "t" + i,
      agent: "agent-" + i,
      chat: "shared",
      group_id: i === 21 ? "other" : "g",
    });
  const args = { offset: 0, group_id: "g", source: "acp" };
  const first = db.dashboard(args);
  assert.equal(first.agents.length, 20);
  assert.equal(first.next_offset, 20);
  assert.equal(first.totals.unchecked, 21);
  assert.equal(first.totals.active, 21);
  assert.deepEqual(first.totals.by_status, { unknown: 21 });
  const last = db.dashboard({ ...args, offset: 20 });
  assert.equal(last.agents.length, 1);
  assert.deepEqual(last.totals, first.totals);
  assert.equal(last.next_offset, null);
  assert.equal(db.dashboard({ ...args, agent_id: "agent-1" }).totals.total, 1);
  assert.equal(db.dashboard({ ...args, source: "mcp" }).totals.total, 0);
  assert.equal(other.dashboard(args).totals.total, 0);
});
