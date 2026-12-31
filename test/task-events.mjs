import test from "node:test";
import assert from "node:assert/strict";
import { ChatEvents } from "../dist/task-events.js";

const chunk = (seq, content, type = "text") => ({
  task_id: "r",
  seq,
  type,
  content,
});

test("WS suffix waits for HTTP including intervening tool events, delivered once", async () => {
  const events = [];
  const stream = new ChatEvents(
    "r",
    -1,
    async (e) => events.push(e.content),
    assert.fail,
  );
  stream.push(chunk(2, "world"));
  stream.push({ ...chunk(0, "wrong"), task_id: "other" });
  await stream.flush();
  assert.equal(stream.cursor, -1);
  assert.deepEqual(events, []);
  stream.history([
    chunk(0, "hello"),
    chunk(1, "bash", "tool_use"),
    chunk(2, "world"),
  ]);
  stream.push(chunk(2, "world"));
  stream.push(chunk(3, "!"));
  stream.history([chunk(3, "!")]);
  await stream.flush();
  assert.deepEqual(events, ["hello", "bash", "world", "!"]);
  assert.equal(stream.cursor, 3);
});

test("live contiguous text does not wait for polling and gaps can resolve on WS", async () => {
  const events = [];
  const stream = new ChatEvents(
    "r",
    -1,
    async (e) => events.push(e.content),
    assert.fail,
  );
  stream.push(chunk(0, "one"));
  stream.push(chunk(2, "three"));
  await stream.flush();
  assert.deepEqual(events, ["one"]);
  assert.equal(stream.cursor, 0);
  stream.push(chunk(1, "two"));
  await stream.flush();
  assert.deepEqual(events, ["one", "two", "three"]);
});

test("reconnect restores earlier history before a live tool result", async () => {
  const events = [];
  const stream = new ChatEvents(
    "r",
    1,
    async (e) => events.push(e.content),
    async (rows) => events.push(rows[0].content),
  );
  stream.push(chunk(2, "output", "tool_result"));
  await stream.flush();
  assert.deepEqual(events, []);
  stream.history([
    chunk(1, "start", "tool_use"),
    chunk(2, "output", "tool_result"),
  ]);
  stream.history([chunk(2, "output", "tool_result")]);
  await stream.flush();
  assert.deepEqual(events, ["start", "output"]);
});

test("failed ACP notification leaves cursor at last successful event", async () => {
  const events = [];
  const stream = new ChatEvents(
    "r",
    -1,
    async (e) => {
      if (e.seq === 1) throw Error("disconnected");
      events.push(e.content);
    },
    assert.fail,
  );
  stream.history([chunk(0, "hello"), chunk(1, " "), chunk(2, "world")]);
  await assert.rejects(stream.flush(), /disconnected/);
  assert.equal(stream.cursor, 0);
  assert.deepEqual(events, ["hello"]);
});

test("resume includes earlier pages up to the saved cursor without looping on a repeated page", async () => {
  const { resumeChunks } = await import("../dist/api.js");
  const pages = [
    [chunk(0, "a")],
    [chunk(0, "a"), chunk(1, "b")],
    [chunk(1, "b")],
  ];
  const paths = [];
  const api = {
    get: async (path, schema) => {
      paths.push(path);
      return schema.parse(pages.shift());
    },
  };
  const rows = await resumeChunks(api, "r", 2, new AbortController().signal);
  assert.deepEqual(
    rows.map((r) => r.content),
    ["a", "b"],
  );
  assert.deepEqual(paths, [
    "tasks/r/messages",
    "tasks/r/messages?since=0",
    "tasks/r/messages?since=1",
  ]);
});

test("a gap wakes HTTP once per burst, including after reconnect", async () => {
  let wakes = 0;
  const stream = new ChatEvents(
    "r",
    1,
    async () => {},
    async () => {},
    () => wakes++,
  );
  stream.push(chunk(2, "a"));
  stream.push(chunk(3, "b"));
  assert.equal(wakes, 1);
  stream.history([chunk(1, "prefix")]);
  stream.push(chunk(5, "c"));
  assert.equal(wakes, 2);
  await stream.flush();
  assert.equal(stream.cursor, 3);
});

test("resume at the end of a page reads new events before processing a terminal run", async () => {
  const { resumeChunks } = await import("../dist/api.js");
  const pages = [[chunk(0, "a")], [chunk(1, "b")]];
  const api = { get: async (_, schema) => schema.parse(pages.shift()) };
  const rows = await resumeChunks(api, "r", 0, new AbortController().signal);
  assert.deepEqual(
    rows.map((row) => row.content),
    ["a", "b"],
  );
});
