import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { issueMode } from "../dist/issue-mode.js";

async function replay(events, replies, result, cursor = -1) {
  const db = new DatabaseSync(":memory:");
  const api = {
    async get(path, schema) {
      if (path.endsWith("task-runs"))
        return schema.parse([
          {
            id: "r",
            agent_id: "a",
            trigger_comment_id: "c",
            status: "completed",
            result,
          },
        ]);
      if (path.split("?")[0] === "tasks/r/messages")
        return schema.parse(
          events.map((e, i) => ({ task_id: "r", seq: i + 1, ...e })),
        );
      assert.equal(path, "issues/iss/comments");
      return schema.parse(
        replies.map((content, i) => ({
          id: "reply" + i,
          content,
          source_task_id: "r",
          author_id: "a",
        })),
      );
    },
  };
  const mode = issueMode(db, api, { id: "a", name: "Agent" });
  db.exec(
    "INSERT INTO issue_mode(session,issue,label,request,comment) VALUES('s','iss','DEV-1','q','c')",
  );
  db.prepare("UPDATE issue_mode SET task=?,seq=? WHERE session='s'").run("r", cursor);
  let text = "";
  const calls = [], updates = [], order = [];
  try {
    await mode.handle({
      session: "s",
      content: "/mc resume",
      plain: true,
      signal: new AbortController().signal,
      say: (chunk) => {
        text += chunk;
      },
      think: () => {},
      toolCall: (call) => {
        calls.push(call);
        order.push("start-" + call.toolCallId);
      },
      toolUpdate: (update) => {
        updates.push(update);
        order.push("end-" + update.toolCallId);
      },
    });
    return { text, calls, updates, order };
  } finally {
    db.close();
  }
}

test("Issue Mode hides sensitive tool fields in title, rawInput and locations", async () => {
  const { calls } = await replay(
    [
      {
        tool: "Bash",
        input: {
          command: 'cmd --password "FAKE_VALUE more"',
          description: "API_KEY=FAKE_VALUE",
        },
      },
      { tool: "Read", input: { path: "/private/token/FAKE_VALUE.txt" } },
      { tool: "Grep", input: { pattern: "Authorization: Bearer FAKE_VALUE" } },
      { tool: "Bash", input: { command: "echo ok" } },
    ].map((e) => ({ ...e, type: "tool_use" })),
    [],
  );
  assert.equal(calls.length, 4);
  assert.doesNotMatch(JSON.stringify(calls), /FAKE_VALUE/);
  assert.equal(calls[3].rawInput.command, "echo ok");
});

test("Issue Mode preserves stream boundaries and reconciles comments and fallback only once", async () => {
  for (const [parts, comments, result, expected] of [
    [["O", "K"], ["OK"], undefined, "OK"],
    [["O", "K"], [], "OK", "OK"],
    [["line", "\n  ", "next"], ["line\n  next"], undefined, "line\n  next"],
    [["hel"], ["hello"], undefined, "hello"],
    [["O", "K"], ["OK", "more"], undefined, "OK\n\nmore"],
    [["not OK"], ["OK"], undefined, "not OK\n\n---\n\nOK"],
    [[], ["OK"], undefined, "OK"],
  ]) {
    const { text } = await replay(
      parts.map((content) => ({ type: "text", content })),
      comments,
      result,
    );
    assert.equal(text, expected);
  }
});

test("command output preserves long streams, exit status and upstream truncation", async () => {
  const { formatToolResult } = await import("../dist/issue-mode.js");
  const event = {task_id:"t", seq:1, call_id:"c", type:"tool_result", tool:"Bash",
    output:{stdout:"a".repeat(20000), stderr:"warning\n-----BEGIN PRIVATE KEY-----\nHIDDEN\n-----END PRIVATE KEY-----",exit_code:2}, output_truncated:true};
  const update = formatToolResult("t", event, new Map());
  assert.equal(update.status, "failed");
  assert.equal(update.rawOutput.exitCode, 2);
  assert.equal(update.content[0].content.text, "[stdout]\n" + "a".repeat(20000) + "\n[stderr]\nwarning\n[redacted]\n[Output truncated by Multica]");
  assert.doesNotMatch(JSON.stringify(update), /HIDDEN/);
  assert.doesNotMatch(JSON.stringify(formatToolResult("t", {...event,tool:"Read"}, new Map())), /warning/);
});

test("running commands preserve Multica task paths and mask credential lines", async () => {
  const { formatToolCall } = await import("../dist/issue-mode.js");
  const path = "/home/multica/workspaces/sit/task-31977f328649/workdir";
  const command = `cd ${path}\nTOKEN=hidden sk-1234567890123456\nnpm test`;
  const call = formatToolCall("run", { tool: "Bash", seq: 1, input: { command, timeout: 280000 } });
  assert.equal(call.rawInput.command, `cd ${path}\n[redacted]\nnpm test`);
  assert.ok(call.content[0].content.text.includes(call.rawInput.command));
  assert.doesNotMatch(JSON.stringify(call), /hidden|1234567890123456/);
});

test("running MCP calls show the query and protect sensitive arguments", async () => {
  const { formatToolCall } = await import("../dist/issue-mode.js");
  const call = formatToolCall("run", { tool: "mcp__figma-handoff__search_specs", seq: 2,
    input: { query: "align-justify", api_key: "hidden", description: "Search" } });
  assert.match(call.title, /align-justify/);
  assert.match(call.content[0].content.text, /align-justify/);
  assert.doesNotMatch(JSON.stringify(call), /hidden/);
});

test("MCP results retain readable text when Multica cuts off JSON", async () => {
  const { formatToolResult } = await import("../dist/issue-mode.js");
  const update = formatToolResult("run", {
    tool: "mcp__figma-handoff__get_frame", call_id: "frame",
    output: '[{"type":"text","text":"Rich Text Editor\\nAlignment',
    output_truncated: true,
  }, new Map());
  assert.equal(update.content[0].content.text, "Rich Text Editor\nAlignment\n[Output truncated by Multica]");
});

const start = (call_id) => ({
  type: "tool_use",
  tool: "Bash",
  call_id,
  input: { command: "pwd" },
});
const result = (call_id) => ({ type: "tool_result", call_id, output: "ok" });

test("issue resume only delivers unseen text and reopens unfinished calls before updates", async () => {
  const events = [
    { type: "text", content: "Hello " },
    start("closed"),
    result("closed"),
    start("live"),
    result("live"),
    { type: "text", content: "world" },
  ];
  const resumed = await replay(events, ["Hello world"], undefined, 4);
  assert.equal(resumed.text, "world");
  assert.deepEqual(resumed.order, ["start-live", "end-live"]);
  assert.equal(resumed.updates[0].content[0].content.text, "ok");
  const afterAll = await replay(events, ["Hello world"], undefined, 6);
  assert.equal(afterAll.text, "");
  assert.deepEqual(afterAll.order, []);
  const fallback = await replay(events.slice(0, 1), [], "Hello world", 1);
  assert.equal(fallback.text, "world");
});

test("same-name calls finish by ID, ignore unknown results and close every missing result", async () => {
  const ended = await replay(
    [start("a"), start("b"), result("unknown"), result("b"), result("b")],
    ["done"],
  );
  assert.deepEqual(ended.order, ["start-a", "start-b", "end-b", "end-a"]);
  assert.deepEqual(
    ended.updates.map((u) => u.status),
    ["completed", "failed"],
  );
  assert.match(ended.updates[1].content[0].content.text, /without a result/);
  const missing = await replay([start("a"), start("b")], ["done"]);
  assert.deepEqual(missing.order, ["start-a", "start-b", "end-a", "end-b"]);
  const anonymous = await replay(
    [start(null), start(null), { ...result(null), tool: "Bash" }, result(null)],
    ["done"],
  );
  assert.deepEqual(anonymous.order, [
    "start-r:1",
    "start-r:2",
    "end-r:1",
    "end-r:2",
  ]);
});

test("Bash preserves JSON text and keeps unrelated -p arguments filtered", async () => {
  const { formatToolResult, formatToolCall } = await import("../dist/issue-mode.js");
  for (const output of ['{"status":"ok","text":"item","count":2}', '[1,2]', '["red","blue"]', '"value"']) {
    const result = formatToolResult("r", {tool:"Bash",call_id:"one",output});
    assert.equal(result.content[0].content.text,output);
  }
  const visible = "cd /home/multica/task-31977f328649; mkdir -p build";
  const call = command => formatToolCall("r",{seq:1, tool:"Bash", input:{command}});
  assert.equal(call(visible).rawInput.command,visible);
  assert.match(call(visible).title,/mkdir -p build/);
  for (const command of ["mkdir -p build && client -p HIDDEN","mkdir -p build; TOKEN=HIDDEN","client -p HIDDEN"]) {
    assert.doesNotMatch(JSON.stringify(call(command)),/HIDDEN/);
  }
});
