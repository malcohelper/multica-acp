import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { API } from "../dist/api.js";

test("rejects plain HTTP and unsafe path IDs", async () => {
  assert.throws(() => new API({ ...undefined }).history("../messages"));
  const original = process.env.MULTICA_SERVER_URL;
  process.env.MULTICA_SERVER_URL = "http://example.org";
  try {
    assert.throws(() => new API(), /HTTPS/);
  } finally {
    if (original === undefined) delete process.env.MULTICA_SERVER_URL;
    else process.env.MULTICA_SERVER_URL = original;
  }
});

test(
  "ACP over stdio: create, reply, restart, load, scope isolation, cancel and permission errors",
  { timeout: 15000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "multica-test-"));
    const external = [];
    const html =
      "<html><head><title>Page</title></head><body><h1>Xin Chào!</h1><script>secret()</script></body></html>";
    const attachment = {
      id: "file-md",
      filename: "hello.md",
      size_bytes: 13,
      download_url: "https://example.org/private-signed-link",
    };
    let creates = 0,
      mode = false,
      keys = [],
      wrong = false,
      closed = false,
      stopped = false,
      cancelled = false;
    let sends = 0,
      posts = 0,
      polls = 0,
      replyMode = "chat";
    const server = createServer(async (req, res) => {
      if (req.url?.startsWith("/ws?")) {
        res.statusCode = 404;
        return res.end();
      }
      assert.equal(req.headers.authorization, "Bearer test-only");
      assert.equal(req.headers["x-workspace-id"], "workspace");
      const reply = (x) => res.end(JSON.stringify(x));
      let body = "";
      for await (const part of req) body += part;
      if (req.url === "/api/agents") return reply([{ id: "a", name: "Test" }]);
      if (req.url === "/api/attachments/file-md")
        return reply({ ...attachment, download_url: "/blob" });
      if (req.url === "/api/attachments/file-html")
        return reply({
          id: "file-html",
          download_url: "/page",
          size_bytes: Buffer.byteLength(html),
        });
      if (req.url === "/page") return res.end(html);
      if (req.url === "/blob") return res.end("Hello world!\n");
      if (req.url === "/api/chat/sessions") {
        creates++;
        assert.equal(JSON.parse(body).agent_id, "a");
        return reply({ id: "chat" });
      }
      if (req.url === "/api/issues/ABC-1" || req.url === "/api/issues/iss")
        return reply({
          id: "iss",
          identifier: "ABC-1",
          title: "Fix",
          assignee_type: "agent",
          assignee_id: wrong ? "b" : "a",
          status_category: closed ? "done" : "todo",
          workspace_id: "workspace",
          status: "todo",
        });
      if (mode && req.url === "/api/issues/iss/task-runs")
        return reply(
          keys.length
            ? [
                {
                  id: "other",
                  agent_id: "b",
                  trigger_comment_id: "trigger",
                  status: "completed",
                  result: "wrong",
                },
                {
                  id: "issueTask",
                  can_supplement: true,
                  agent_id: "a",
                  trigger_comment_id: "trigger",
                  status: cancelled
                    ? "cancelled"
                    : stopped
                      ? "running"
                      : "completed",
                },
              ]
            : [],
        );
      if (mode && req.url === "/api/tasks/issueTask/cancel") {
        cancelled = true;
        res.writeHead(204);
        return res.end();
      }
      if (mode && req.url?.startsWith("/api/tasks/issueTask/messages"))
        return reply([
          {
            task_id: "issueTask",
            seq: 1,
            type: "thinking",
            content: "checking runtime preflight",
          },
          {
            task_id: "issueTask",
            seq: 2,
            type: "tool_use",
            call_id: "call-bash-1",
            tool: "Bash",
            input: {
              command: "bash check.sh",
              description: "Run preflight check",
            },
          },
          {
            task_id: "issueTask",
            seq: 3,
            type: "tool_result",
            call_id: "call-bash-1",
            tool: "Bash",
            output: "preflight OK\nsecret output",
            content: "secret output",
          },
          { task_id: "issueTask", seq: 4, type: "text", content: "progress" },
          { task_id: "other", seq: 5, type: "text", content: "wrong" },
        ]);
      if (mode && req.url === "/api/issues/iss/comments") {
        if (req.method === "GET")
          return reply([
            {
              id: "reply",
              source_task_id: "issueTask",
              author_id: "a",
              content: "finished",
              attachments: [attachment],
            },
          ]);
        if (JSON.parse(body).steer_task_ids) {
          assert.deepEqual(JSON.parse(body).steer_task_ids, ["issueTask"]);
          assert.equal(
            JSON.parse(body).content,
            "[@Agent](mention://agent/a) refine",
          );
          return reply({ id: "steered" });
        }
        assert.equal(
          JSON.parse(body).content,
          "[@Agent](mention://agent/a) check the issue",
        );
        keys.push(req.headers["idempotency-key"]);
        if (keys.length === 1) {
          res.writeHead(503);
          return res.end();
        }
        return reply({ id: "trigger" });
      }
      if (req.url === "/api/issues/iss/task-runs")
        return reply([{ id: "abc", status: "running" }]);
      if (req.url === "/api/issues/iss/usage")
        return reply({
          total_input_tokens: 1,
          total_output_tokens: 2,
          total_cache_read_tokens: 3,
          total_cache_write_tokens: 4,
          unreported_task_count: 1,
        });
      if (req.url === "/api/issues/iss/comments") {
        assert.match(JSON.parse(body).content, /mention:\/\/agent\/a/);
        posts++;
        return reply({});
      }
      if (req.url === "/api/tasks/run/usage")
        return reply({
          usage: [
            {
              model: "Test",
              input_tokens: 1,
              output_tokens: 2,
              cache_read_tokens: 3,
              cache_write_tokens: 4,
            },
          ],
        });
      if (req.url?.startsWith("/api/tasks/run/messages"))
        return reply([
          { task_id: "run", seq: 0, type: "tool_use", tool: "Bash", call_id: "remote-1", input: {command:"git status -sb"} },
          { task_id: "run", seq: 1, type: "thinking", content: "hidden" },
          ...(req.url.includes("since=") ? [{task_id:"run",seq:3,type:"tool_result",call_id:"remote-1",tool:"Bash",output:"Exit code 0\nline one\nline two\npassword=PRIVATE_OUTPUT"}] : []),
          { task_id: "run", seq: 2, type: "text", content: "ans" },
          { task_id: "run", seq: 2, type: "text", content: "ans" },
        ]);
      if (req.url === "/api/chat/sessions/chat/pending-task")
        return reply(
          polls++ === 0 ? { task_id: "run", status: "running" } : {},
        );
      assert.equal(req.url, "/api/chat/sessions/chat/messages");
      if (req.method === "POST") {
        sends++;
        const sentText = JSON.parse(body).content;
        if (sentText.endsWith("Continue")) {
          assert.ok(sentText.startsWith("T3 history ("));
          assert.match(sentText, /Project Alpha/);
          assert.doesNotMatch(sentText, /thread=test/);
        }
        replyMode = sentText.includes("=== a.txt")
          ? "multi"
          : sentText.includes("original")
            ? "single"
            : "chat";
        if (sentText === "deny") {
          res.statusCode = 403;
          return reply({ error: "private server data" });
        }
        return reply({ task_id: "run", message_id: "input" });
      }
      if (!sends) return reply([]);
      reply([
        { id: "input", role: "user", content: "hello", task_id: "run" },
        {
          id: "old",
          role: "assistant",
          content: "unrelated",
          task_id: "previous",
        },
        {
          id: "new",
          attachments: [attachment],
          role: "assistant",
          content:
            replyMode === "multi"
              ? [
                  "```diff",
                  "--- a/a.txt",
                  "+++ b/a.txt",
                  "@@ -1 +1 @@",
                  "-one",
                  "+ONE",
                  "```",
                  "```diff",
                  "--- a/b.txt",
                  "+++ b/b.txt",
                  "@@ -1 +1 @@",
                  "-two",
                  "+TWO",
                  "```",
                ].join("\n")
              : replyMode === "single"
                ? "```diff\n--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-original\n+updated\n```"
                : "answer",
          task_id: "run",
        },
        ...external,
      ]);
    });
    server.on("upgrade", (_req, socket) => {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.close();
      rmSync(home, { recursive: true, force: true });
    });
    const start = async () => {
      const p = spawn(
        process.execPath,
        ["dist/cli.js", "serve"],
        {
          env: {
            ...process.env,
            MULTICA_ACP_CONFIG: join(home, "none"),
            MULTICA_TOKEN: "test-only",
            MULTICA_WORKSPACE_ID: "workspace",
            MULTICA_SERVER_URL: "http://127.0.0.1:" + server.address().port,
            MULTICA_ACP_HOME: home,
            MULTICA_ACP_CACHE: "1",
          },
        },
      );
      t.after(() => p.kill());
      const lines = createInterface({ input: p.stdout })[
        Symbol.asyncIterator
      ]();
      let n = 0;
      const write = (method, params, id) =>
        p.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n",
        );
      async function call(method, params, approve = false) {
        write(method, params, ++n);
        const updates = [];
        const thoughts = [];
        const toolEvents = [];
        const commandUpdates = [];
        for (;;) {
          const msg = JSON.parse((await lines.next()).value);
          if (msg.method === "session/request_permission") {
            p.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  outcome: {
                    outcome: "selected",
                    optionId: approve ? "yes" : "no",
                  },
                },
              }) + "\n",
            );
            continue;
          }
          if (msg.id === n)
            return { ...msg, updates, thoughts, toolEvents, commandUpdates };
          const upd = msg.params.update;
          if (upd.sessionUpdate === "agent_thought_chunk") {
            thoughts.push(upd.content.text);
          } else if (
            upd.sessionUpdate === "tool_call" ||
            upd.sessionUpdate === "tool_call_update"
          ) {
            toolEvents.push(upd);
          } else if (upd.sessionUpdate === "available_commands_update") {
            commandUpdates.push(upd.availableCommands);
          } else {
            updates.push(upd.content.text);
          }
        }
      }
      assert.equal(
        (
          await call("initialize", {
            protocolVersion: 1,
            clientCapabilities: {},
          })
        ).result.agentCapabilities.loadSession,
        true,
      );
      return { call, write, p };
    };
    const a = await start();
    const opts = { cwd: home, mcpServers: [] };
    const { sessionId } = (await a.call("session/new", opts)).result;
    const prompt = (text) => ({ sessionId, prompt: [{ type: "text", text }] });
    const chat = await a.call("session/prompt", prompt("hello"));
    assert.deepEqual(chat.toolEvents.map(e => e.status), ["in_progress", "completed"]);
    assert.equal(chat.toolEvents[0].rawInput.command, "git status -sb");
    assert.equal(chat.toolEvents[1].rawOutput.exitCode, 0);
    assert.match(chat.toolEvents[1].content[0].content.text, /line one\nline two\n\[redacted\]/);
    assert.doesNotMatch(JSON.stringify(chat.toolEvents), /PRIVATE_OUTPUT|hidden/);
    assert.deepEqual(
      chat.updates,
      [
        "ans",
        "wer",
        "\n\n📎 **hello.md** · 13 B  \n\`mc: download file-md\`",
        "\n\nTest · input 1 · output 2 · cache read 3 · cache write 4",
      ],
    );
    await a.call("session/prompt", prompt("/mc link ABC-1"));
    a.p.stdin.end();
    await once(a.p, "exit");
    const b = await start();
    assert.ok(
      (await b.call("session/load", { ...opts, cwd: "/other", sessionId }))
        .error,
    );
    assert.deepEqual(
      (await b.call("session/load", { ...opts, sessionId })).updates,
      [
        "hello",
        "unrelated",
        "answer\n\n📎 **hello.md** · 13 B  \n\`mc: download file-md\`",
      ],
    );
    assert.deepEqual(
      (await b.call("session/resume", { ...opts, sessionId })).updates,
      [],
    );
    const run = (text, yes) => b.call("session/prompt", prompt(text), yes);
    const files = (await run("mc: files")).updates.join("");
    assert.match(files, /hello.md/);
    assert.doesNotMatch(files, /private-signed-link/);
    assert.ok((await run("mc: download unknown", true)).error);
    assert.ok((await run("mc: download file-md")).error);
    const saved = (await run("mc: download file-md", true)).updates.join("");
    const local = saved.match(/\]\((.+hello\.md)\)/)[1];
    assert.equal(readFileSync(local, "utf8"), "Hello world!\n");
    assert.match(saved, /Hello world/);
    assert.equal((await run("mc: files")).updates.join("").split("\n\n").slice(1).join("\n\n"), saved);
    external.push(
      { id: "web1", role: "user", content: "from web" },
      {
        id: "web2",
        role: "assistant",
        content: "",
        attachments: [
          {
            id: "file-html",
            filename: "xin-chao.html",
            size_bytes: String(Buffer.byteLength(html)),
          },
        ],
      },
    );
    await b.call("session/load", { ...opts, sessionId });
    const delta = (await run("mc: status", true)).updates.join("");
    assert.match(delta, /from web[\s\S]*xin-chao.html/);
    assert.doesNotMatch(delta, /hello.md|secret\(\)|<h1>/);
    assert.match(delta, /Xin Chào/);
    assert.equal(
      readFileSync(delta.match(/\]\((.+xin-chao\.html)\)/)[1], "utf8"),
      html,
    );
    assert.deepEqual((await run("mc: sync")).updates, ["Multica chat synced."]);
    assert.match(
      (await run("mc: sync all")).updates.join(""),
      /hello.md[\s\S]*from web/,
    );
    assert.match((await run("/mc runs")).updates[0], /abc \| running/);
    assert.match((await run("/mc usage")).updates[0], /Output \| 2/);
    assert.ok((await run("/mc post run")).error);
    assert.equal(posts, 0);
    await run("/mc post run", true);
    assert.equal(posts, 1);
    const path = join(home, "example.txt");
    writeFileSync(path, "original\n");
    assert.ok((await run("/mc file example.txt")).error);
    assert.equal(sends, 1);
    await run("/mc file example.txt", true);
    assert.match((await run("/mc review")).updates[0], /\+updated/);
    assert.ok((await run("/mc apply")).error);
    assert.equal(readFileSync(path, "utf8"), "original\n");
    await run("/mc apply", true);
    assert.equal(readFileSync(path, "utf8"), "updated\n");

    const fileA = join(home, "a.txt");
    const fileB = join(home, "b.txt");
    writeFileSync(fileA, "one\n");
    writeFileSync(fileB, "two\n");
    assert.match(
      (await run("/mc context add a.txt b.txt")).updates[0],
      /Pinned 2 file\(s\)/,
    );
    assert.match((await run("/mc status")).updates[0], /Context \| 2 files/);
    assert.match((await run("/mc context")).updates[0], /a\.txt[\s\S]*b\.txt/);
    await run("/mc file", true);
    const multiDiff = (await run("/mc review")).updates[0];
    assert.match(multiDiff, /\+ONE/);
    assert.match(multiDiff, /\+TWO/);
    await run("/mc apply", true);
    assert.equal(readFileSync(fileA, "utf8"), "ONE\n");
    assert.equal(readFileSync(fileB, "utf8"), "TWO\n");
    assert.match((await run("/mc context rm b.txt")).updates[0], /a\.txt/);
    assert.match((await run("/mc context clear")).updates[0], /Cleared/);
    assert.match((await run("/mc status")).updates[0], /Context \| 0 files/);

    assert.match(
      (
        await run(
          "<t3_code_instructions>local rules</t3_code_instructions>\n<user_request>\nmc: status\n</user_request>\n<runtime_info>acpRegistry</runtime_info>",
        )
      ).updates[0],
      /Context \| 0 files/,
    );
    const envelope =
      "Context handoff (full_thread_summary):\nProvider context handoff. Thread: test.\n\n[Historical user; user_message; thread=test; item=abc; status=completed]\nProject Alpha\n\nUser message:\n";
    assert.match(
      (await run(envelope + "mc: handoff preview")).updates.join(""),
      /Project Alpha/,
    );
    assert.match((await run("Continue")).error.message, /Permission denied/);
    assert.equal(sends, 3);
    assert.match((await run("Continue", true)).updates.join(""), /answer/);
    assert.match(
      (await run(envelope + "mc: handoff status")).updates.join(""),
      /0 pending/,
    );
    assert.match(
      (await run("mc: handoff off")).updates.join(""),
      /Mode \| off/,
    );
    const denied = await b.call("session/prompt", prompt("deny"));
    assert.match(denied.error.message, /403/);
    assert.doesNotMatch(JSON.stringify(denied), /private server data/);
    const wait = b.call("session/prompt", prompt("stop"));
    await new Promise((r) => setTimeout(r, 200));
    b.write("session/cancel", { sessionId });
    assert.equal((await wait).result.stopReason, "cancelled");
    assert.equal(sends, 6);
    mode = true;
    const sid = (await b.call("session/new", opts)).result.sessionId;
    const send = (client, text, approve = false) =>
      client.call(
        "session/prompt",
        { ...prompt(text), sessionId: sid },
        approve,
      );
    const before = creates;
    assert.ok((await send(b, "mc: issue ABC-1")).error);
    wrong = true;
    assert.ok((await send(b, "mc: issue ABC-1", true)).error);
    wrong = false;
    assert.match(
      (await send(b, "mc: issue ABC-1", true)).updates.join(""),
      /enabled/,
    );
    closed = true;
    assert.ok((await send(b, "test")).error);
    closed = false;
    assert.ok((await send(b, "/mc file nope")).error);
    assert.ok((await send(b, "check the issue")).error);
    assert.ok((await send(b, "other text")).error);
    const issueTurn = await send(b, "check the issue");
    const output = issueTurn.updates.join("");
    const thoughtText = issueTurn.thoughts.join("");
    assert.match(output, /progress.*finished.*hello.md/s);
    assert.doesNotMatch(output, /wrong|secret output|\[Bash\]|Posted comment/);
    assert.match(thoughtText, /Posted comment trigger/);
    assert.match(thoughtText, /checking runtime preflight/);
    assert.equal(issueTurn.toolEvents.length, 2);
    assert.equal(issueTurn.toolEvents[0].sessionUpdate, "tool_call");
    assert.equal(issueTurn.toolEvents[0].toolCallId, "call-bash-1");
    assert.equal(issueTurn.toolEvents[0].kind, "execute");
    assert.equal(issueTurn.toolEvents[0].title, "Bash · Run preflight check");
    assert.equal(issueTurn.toolEvents[0].status, "in_progress");
    assert.equal(issueTurn.toolEvents[1].sessionUpdate, "tool_call_update");
    assert.equal(issueTurn.toolEvents[1].toolCallId, "call-bash-1");
    assert.equal(issueTurn.toolEvents[1].status, "completed");
    assert.match(issueTurn.toolEvents[1].content[0].content.text, /preflight OK/);
    assert.doesNotMatch(JSON.stringify(issueTurn.toolEvents), /secret output/);
    assert.equal(keys.length, 2);
    assert.ok(keys[0]);
    assert.equal(keys[0], keys[1]);
    keys = [];
    stopped = true;
    await send(b, "check the issue");
    const watching = send(b, "check the issue");
    await new Promise((r) => setTimeout(r, 250));
    b.write("session/cancel", { sessionId: sid });
    assert.equal((await watching).result.stopReason, "cancelled");
    assert.equal(cancelled, false);
    b.p.stdin.end();
    await once(b.p, "exit");
    const c = await start();
    assert.ok(
      (await c.call("session/load", { ...opts, sessionId: sid })).result,
    );
    assert.match((await send(c, "/mc status")).updates.join(""), /issueTask/);
    assert.ok((await send(c, "/mc chat")).error);
    assert.ok((await send(c, "/mc steer refine")).error);
    assert.match(
      (await send(c, "/mc steer refine", true)).updates.join(""),
      /steered/,
    );
    assert.match((await send(c, "/mc files")).updates.join(""), /hello.md/);
    assert.ok((await send(c, "/mc cancel")).error);
    assert.equal(cancelled, false);
    await send(c, "/mc cancel", true);
    assert.equal(cancelled, true);
    const resumed = (await send(c, "/mc resume")).updates.join("");
    assert.match(resumed, /cancelled/);
    assert.doesNotMatch(resumed, /progress/);
    assert.equal(creates, before);
    assert.equal(keys.length, 2);
    assert.match((await send(c, "/mc chat")).updates.join(""), /Chat Mode/);
  },
);

for (const enabled of [false, true]) testRecovery(enabled);

function testRecovery(enabled) {
  test(
    "recovers cleanly when remote Multica chat is deleted (HTTP 404), memory " +
      enabled,
    { timeout: 15000 },
    async (t) => {
      const home = mkdtempSync(join(tmpdir(), "multica-404-"));
      let created = 0;
      const sent = [];
      const deleted = new Set();
      const server = createServer(async (req, res) => {
        if (req.url?.startsWith("/ws?")) {
          res.statusCode = 404;
          return res.end();
        }
        const reply = (x) => res.end(JSON.stringify(x));
        let body = "";
        for await (const part of req) body += part;
        if (req.url === "/api/agents")
          return reply([{ id: "a", name: "Test" }]);
        if (req.url === "/api/chat/sessions" && req.method === "POST") {
          created++;
          return reply({ id: `chat-${created}` });
        }
        if (req.url?.startsWith("/api/tasks/")) {
          return reply(req.url.endsWith("/usage") ? { usage: [] } : []);
        }
        const m = req.url?.match(/^\/api\/chat\/sessions\/([\w-]+)\/(.+)$/);
        assert.ok(m, `unexpected URL: ${req.url}`);
        const [, cid, rest] = m;
        if (deleted.has(cid)) {
          res.statusCode = 404;
          return reply({ error: "not found" });
        }
        if (rest === "pending-task") return reply({});
        if (rest === "messages" && req.method === "POST") {
          sent.push(JSON.parse(body).content);
          return reply({ task_id: `t-${cid}`, message_id: `m-${cid}` });
        }
        if (rest === "messages" && req.method === "GET") {
          return reply([
            {
              id: `r-${cid}`,
              role: "assistant",
              content: `reply from ${cid}`,
              task_id: `t-${cid}`,
            },
          ]);
        }
        res.statusCode = 404;
        res.end();
      });
      server.on("upgrade", (_req, socket) => {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        server.closeAllConnections?.();
        server.close();
        rmSync(home, { recursive: true, force: true });
      });

      const start = async () => {
        const p = spawn(
          process.execPath,
          ["dist/cli.js", "serve"],
          {
            env: {
              ...process.env,
              MULTICA_ACP_CONFIG: join(home, "none"),
              MULTICA_TOKEN: "test-only",
              MULTICA_WORKSPACE_ID: "workspace",
              MULTICA_SERVER_URL: "http://127.0.0.1:" + server.address().port,
              MULTICA_ACP_HOME: home,
            },
          },
        );
        t.after(() => p.kill());
        const lines = createInterface({ input: p.stdout })[
          Symbol.asyncIterator
        ]();
        let n = 0;
        async function call(method, params) {
          const id = ++n;
          p.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n",
          );
          const updates = [];
          for (;;) {
            const msg = JSON.parse((await lines.next()).value);
            if (msg.id === id) return { ...msg, updates };
            if (msg.params?.update?.sessionUpdate === "available_commands_update")
              continue;
            if (msg.params?.update?.sessionUpdate === "agent_message_chunk") updates.push(msg.params.update.content.text);
          }
        }
        await call("initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
        });
        return { call, p };
      };

      const a = await start();
      const { sessionId } = (
        await a.call("session/new", { cwd: home, mcpServers: [] })
      ).result;
      const ask = (client, text) =>
        client.call("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text }],
        });
      assert.match(
        (await ask(a, "mc: memory")).updates.join(""),
        /memory on · 0\/6/,
      );
      const sender =
        '[T3 Code: the agent in T3 thread "test-session" sent this message, not the user.]\n\n';
      const split = (parts) =>
        a.call("session/prompt", {
          sessionId,
          prompt: parts.map((text) => ({ type: "text", text })),
        });
      assert.ok((await split(["mc: memory on", "extra"])).error);
      if (!enabled)
        assert.match(
          (
            await split([
              "<t3_code_instructions>rules</t3_code_instructions>",
              "<user_request>",
              sender + "mc: memory off",
              "</user_request>",
            ])
          ).updates.join(""),
          /memory off/,
        );
      const t1 = await split([
        "<t3_code_instructions>rules</t3_code_instructions>",
        "<user_request>",
        "số 1",
        "</user_request>",
      ]);
      assert.match(t1.updates.join(""), /reply from chat-1/);

      // Delete chat-1 remotely; next turn on the SAME T3 session must recover.
      deleted.add("chat-1");
      const t2 = await a.call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "tôi vừa trả lời số mấy" }],
      });
      assert.match(t2.updates.join(""), /deleted \(404\)/);
      assert.match(t2.updates.join(""), /reply from chat-2/);
      assert.equal(sent[0], "số 1");
      if (enabled) {
        assert.match(sent[1], /"user":"số 1","assistant":"reply from chat-1"/);
        assert.ok(sent[1].endsWith("tôi vừa trả lời số mấy"));
      } else assert.equal(sent[1], "tôi vừa trả lời số mấy");
      a.p.stdin.end();
      await once(a.p, "exit");

      // Delete chat-2 remotely before restarting; session/load must recover cleanly.
      deleted.add("chat-2");
      const b = await start();
      const loaded = await b.call("session/load", {
        cwd: home,
        mcpServers: [],
        sessionId,
      });
      assert.equal(loaded.error, undefined);
      assert.match(loaded.updates.join(""), /deleted \(404\)/);
      assert.equal(created, 3);
      assert.equal(sent.length, 2);
      const c = await start();
      const opts = { cwd: home, mcpServers: [], sessionId };
      assert.equal((await c.call("session/resume", opts)).error, undefined);
      await ask(c, "again");
      assert.equal(sent[2].includes("số 1"), enabled);
      assert.equal(sent[2].includes("tôi vừa trả lời số mấy"), enabled);
      assert.equal(
        sent[2].split("Previous conversation").length,
        enabled ? 2 : 1,
      );
      await ask(c, "next");
      assert.equal(sent[3], "next");
      deleted.add("chat-3");
      assert.equal((await c.call("session/resume", opts)).error, undefined);
      assert.match(
        (await ask(c, sender + "/mc forget")).updates.join(""),
        /cleared/,
      );
      await ask(c, "fresh");
      assert.equal(sent[4], "fresh");
      assert.equal(sent.length, 5);
    },
  );
}

test(
  "creates remote chat lazily so empty probes and local commands create zero chats and queued replies arrive automatically",
  { timeout: 30000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "multica-lazy-"));
    let historyGets = 0;
    let created = 0, queued = false, finished = false, posts = 0, checks = 0;
    const server = createServer(async (req, res) => {
      if (req.url?.startsWith("/ws?")) {
        res.statusCode = 404;
        return res.end();
      }
      const reply = (x) => res.end(JSON.stringify(x));
      if (req.url === "/api/agents") return reply([{ id: "a", name: "Test" }]);
      if (req.url === "/api/chat/sessions" && req.method === "POST") {
        created++;
        return reply({ id: `lazy-${created}` });
      }
      if (req.url?.startsWith("/api/tasks/"))
        return reply(req.url.endsWith("/usage") ? { usage: [] } : []);
      const m = req.url?.match(/^\/api\/chat\/sessions\/([\w-]+)\/(.+)$/);
      assert.ok(m, `unexpected URL: ${req.url}`);
      const [, cid, rest] = m;
      if (rest === "messages" && req.method === "GET") historyGets++;
      if (rest === "pending-task") {
        if (!queued) return reply({});
        if (++checks === 1) return reply({
          task_id: "first", status: "running", queued_tasks: [{task_id: "second"}],
        });
        if (checks === 2) return reply({task_id:"second", status:"queued"});
        if (checks === 3) return reply({task_id:"second", status:"running"});
        queued = false;
        finished = true;
        return reply({});
      }
      if (rest === "messages" && req.method === "POST" && queued) {
        posts++;
        return reply({task_id:"second", message_id:"mine"});
      }
      if (rest === "messages" && req.method === "GET" && finished)
        return reply([
          {id:"mine",role:"user",content:"local request",task_id:"second"},
          {id:"answer",role:"assistant",content:"delayed answer",task_id:"second"},
        ]);
      if (rest === "messages" && req.method === "POST")
        return reply({ task_id: `t-${cid}`, message_id: `m-${cid}` });
      if (rest === "messages" && req.method === "GET")
        return reply([
          {
            id: `r-${cid}`,
            role: "assistant",
            content: `ok from ${cid}`,
            task_id: `t-${cid}`,
          },
          ...(historyGets > 1 ? [{id:"external",role:"user",content:"web update"}] : []),
        ]);
      res.statusCode = 404;
      res.end();
    });
    server.on("upgrade", (_req, socket) => {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections?.();
      server.close();
      rmSync(home, { recursive: true, force: true });
    });

    let approveTracking = false;
    const start = async () => {
      const p = spawn(
        process.execPath,
        ["dist/cli.js", "serve"],
        {
          env: {
            ...process.env,
            MULTICA_ACP_CONFIG: join(home, "none"),
            MULTICA_TOKEN: "test-only",
            MULTICA_WORKSPACE_ID: "workspace",
            MULTICA_SERVER_URL: "http://127.0.0.1:" + server.address().port,
            MULTICA_ACP_HOME: home,
          },
        },
      );
      t.after(() => p.kill());
      const lines = createInterface({ input: p.stdout })[
        Symbol.asyncIterator
      ]();
      let n = 0;
      async function call(method, params) {
        const id = ++n;
        p.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n",
        );
        const updates = [];
        for (;;) {
          const msg = JSON.parse((await lines.next()).value);
          if (msg.method === "session/request_permission") {
            assert.match(msg.params.toolCall.title, /Share this task/);
            p.stdin.write(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{
              outcome:{outcome:"selected",optionId:approveTracking?"yes":"no"},
            }}) + "\n");
            continue;
          }
          if (msg.id === id) return { ...msg, updates };
          if (msg.params?.update?.sessionUpdate === "available_commands_update")
            continue;
          if (msg.params?.update?.sessionUpdate === "agent_message_chunk") updates.push(msg.params.update.content.text);
        }
      }
      await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      return { call, p };
    };

    const a = await start();
    // Simulate repeated T3 health probes opening empty sessions.
    await a.call("session/new", { cwd: home, mcpServers: [] });
    await a.call("session/new", { cwd: home, mcpServers: [] });
    const { sessionId } = (
      await a.call("session/new", { cwd: home, mcpServers: [] })
    ).result;
    assert.equal(created, 0);

    const ask = (client, text) =>
      client.call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
      });
    assert.match((await ask(a, "mc: status")).updates.join(""), /Test/);
    assert.match(
      (await ask(a, "mc: sync")).updates.join(""),
      /No remote chat yet/,
    );
    assert.match(
      (await ask(a, "mc: files")).updates.join(""),
      /No remote chat yet/,
    );
    assert.equal(created, 0);
    a.p.stdin.end();
    await once(a.p, "exit");

    // Reopen lazy session before any message is sent — still zero remote chats.
    const b = await start();
    assert.equal(
      (await b.call("session/load", { cwd: home, mcpServers: [], sessionId }))
        .error,
      undefined,
    );
    assert.equal(
      (await b.call("session/resume", { cwd: home, mcpServers: [], sessionId }))
        .error,
      undefined,
    );
    assert.equal(created, 0);

    // First real chat creates exactly one remote session; second turn reuses it.
    assert.match((await ask(b, "hello")).updates.join(""), /ok from lazy-1/);
    assert.equal(created, 1);
    assert.equal(historyGets, 1);
    const followup = (await ask(b, "again")).updates.join("");
    assert.match(followup, /ok from lazy-1/);
    assert.match(followup, /web update/);
    assert.equal(historyGets, 2);
    assert.doesNotMatch((await ask(b, "/mc:sync")).updates.join(""), /web update/);
    queued = true;
    const automatic = (await ask(b, "local request")).updates.join("");
    assert.equal(automatic, "delayed answer");
    assert.equal(checks, 4);
    const synced = (await ask(b, "/mc:sync")).updates.join("");
    assert.doesNotMatch(synced, /local request|delayed answer/);
    assert.equal(posts, 1);
    assert.equal(created, 1);
    queued = true;
    checks = 1;
    finished = false;
    const interrupted = ask(b, "new request");
    while (posts < 2) await new Promise(resolve => setTimeout(resolve, 10));
    b.p.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"session/cancel",params:{sessionId}}) + "\n");
    assert.equal((await interrupted).result.stopReason, "cancelled");
    const resumed = await ask(b, "continue");
    assert.match(resumed.updates.join(""), /delayed answer/);
    assert.equal(posts, 2);
    assert.match((await ask(b, "/mc:resume")).updates.join(""), /No active run/);
    assert.equal(posts, 2);
    assert.match((await ask(b, "/mc:tasks")).updates.join(""), /No matching tasks/);
    assert.ok((await ask(b, "/mc:track")).error);
    assert.match((await ask(b, "/mc:tasks")).updates.join(""), /No matching tasks/);
    approveTracking = true;
    assert.match((await ask(b, "/mc:track")).updates.join(""), /Tracking .second/);
    assert.match((await ask(b, "/mc:tasks refresh")).updates.join(""), /second .*Test .*acp .*completed/);
    assert.match((await ask(b, "/mc:result second")).updates.join(""), /delayed answer/);
    assert.match((await ask(b, "/mc:result unknown")).updates.join(""), /Unknown MCP task/);
    // Keep the same MCP process open while ACP revokes a shared task.
    const {Client} = await import("@modelcontextprotocol/sdk/client/index.js");
    const {StdioClientTransport} = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const client = new Client({name:"acp-sharing",version:"1"});
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: ["dist/cli.js","mcp"],
        env: {
          MULTICA_ACP_CONFIG: join(home,"none"), MULTICA_ACP_HOME:home,
          MULTICA_TOKEN:"test-only", MULTICA_WORKSPACE_ID:"workspace",
          MULTICA_SERVER_URL:"http://127.0.0.1:"+server.address().port,
        },
      }));
      const read = () => client.callTool({name:"multica_task_result",arguments:{task_id:"second"}});
      assert.equal((await read()).structuredContent.text,"delayed answer");
      assert.match((await ask(b, "/mc:untrack second")).updates.join(""), /Removed/);
      assert.equal((await read()).isError,true);
    } finally {
      await client.close();
    }
    assert.equal(posts, 2);
    assert.equal(created, 1);
  },
);

test(
  "Issue Mode omits local locations on remote image Read and auto-renders verified image attachments",
  { timeout: 15000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "multica-img-"));
    const fakePng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52,
    ]);
    const badPng = Buffer.from("definitely not a png payload");
    let pngDownloads = 0;
    let posted = false;

    const server = createServer(async (req, res) => {
      if (req.url?.startsWith("/ws?")) {
        res.statusCode = 404;
        return res.end();
      }
      assert.equal(req.headers.authorization, "Bearer test-only");
      assert.equal(req.headers["x-workspace-id"], "workspace");
      const reply = (x) => res.end(JSON.stringify(x));
      let body = "";
      for await (const part of req) body += part;
      const port = server.address().port;

      if (req.url === "/api/agents") return reply([{ id: "a", name: "Test" }]);
      if (req.url === "/api/issues/ABC-2" || req.url === "/api/issues/iss-img")
        return reply({
          id: "iss-img",
          identifier: "ABC-2",
          title: "Image pilot",
          assignee_type: "agent",
          assignee_id: "a",
          status_category: "in_progress",
          workspace_id: "workspace",
          status: "in_progress",
        });
      if (req.url === "/api/issues/iss-img/task-runs")
        return reply(
          posted
            ? [
                {
                  id: "run-img",
                  agent_id: "a",
                  trigger_comment_id: "trig-img",
                  status: "completed",
                },
              ]
            : [],
        );
      if (req.url?.startsWith("/api/tasks/run-img/messages"))
        return reply([
          {
            task_id: "run-img",
            seq: 1,
            type: "tool_use",
            call_id: "call-read-img",
            tool: "Read",
            input: {
              file_path:
                "/home/multica/workspaces/sit-abc/workdir/evidence/b/tc02-table.png",
            },
          },
          {
            task_id: "run-img",
            seq: 2,
            type: "tool_result",
            call_id: "call-read-img",
            tool: "Read",
            output: "[{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"data\":\"truncated",
            output_truncated: true,
          },
          {
            task_id: "run-img",
            seq: 3,
            type: "tool_use",
            call_id: "call-read-code",
            tool: "Read",
            input: {
              file_path: "/home/multica/workspaces/sit-abc/src/index.ts",
            },
          },
          {
            task_id: "run-img",
            seq: 4,
            type: "tool_result",
            call_id: "call-read-code",
            tool: "Read",
            output: "export const ok = true;",
          },
          {
            task_id: "run-img",
            seq: 5,
            type: "text",
            content: "All 6 TCs passed.",
          },
        ]);
      if (req.url === "/api/issues/iss-img/comments") {
        if (req.method === "POST") {
          posted = true;
          return reply({ id: "trig-img" });
        }
        return reply([
          {
            id: "reply-img",
            source_task_id: "run-img",
            author_id: "a",
            content: "All 6 TCs passed.",
            attachments: [
              {
                id: "att-png",
                filename: "tc02-revisit-bars.png",
                size_bytes: fakePng.length,
              },
              {
                id: "att-bad",
                filename: "corrupt.png",
                size_bytes: badPng.length,
              },
              {
                id: "att-md",
                filename: "report.md",
                size_bytes: 12,
              },
            ],
          },
        ]);
      }
      if (req.url === "/api/attachments/att-png")
        return reply({
          id: "att-png",
          url: `http://127.0.0.1:${port}/api/attachments/att-png/download`,
          size_bytes: fakePng.length,
        });
      if (req.url === "/api/attachments/att-png/download") {
        pngDownloads++;
        res.setHeader("content-type", "image/png");
        return res.end(fakePng);
      }
      if (req.url === "/api/attachments/att-bad")
        return reply({
          id: "att-bad",
          url: `http://127.0.0.1:${port}/api/attachments/att-bad/download`,
          size_bytes: badPng.length,
        });
      if (req.url === "/api/attachments/att-bad/download")
        return res.end(badPng);
      res.statusCode = 404;
      res.end();
    });
    server.on("upgrade", (_req, socket) => {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections?.();
      server.close();
      rmSync(home, { recursive: true, force: true });
    });

    const start = async (extraEnv = {}) => {
      const p = spawn(
        process.execPath,
        ["dist/cli.js", "serve"],
        {
          env: {
            ...process.env,
            MULTICA_ACP_CONFIG: join(home, "none"),
            MULTICA_TOKEN: "test-only",
            MULTICA_WORKSPACE_ID: "workspace",
            MULTICA_SERVER_URL: "http://127.0.0.1:" + server.address().port,
            MULTICA_ACP_HOME: home,
            ...extraEnv,
          },
        },
      );
      t.after(() => p.kill());
      const lines = createInterface({ input: p.stdout })[
        Symbol.asyncIterator
      ]();
      let n = 0;
      async function call(method, params, approve = false) {
        const id = ++n;
        p.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n",
        );
        const updates = [];
        const toolEvents = [];
        for (;;) {
          const msg = JSON.parse((await lines.next()).value);
          if (msg.id === id) return { ...msg, updates, toolEvents };
          if (msg.method === "session/request_permission") {
            p.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  outcome: {
                    outcome: "selected",
                    optionId: approve ? "yes" : "no",
                  },
                },
              }) + "\n",
            );
            continue;
          }
          const u = msg.params?.update;
          if (u?.sessionUpdate === "agent_message_chunk")
            updates.push(u.content.text);
          else if (
            u?.sessionUpdate === "tool_call" ||
            u?.sessionUpdate === "tool_call_update"
          )
            toolEvents.push(u);
        }
      }
      await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      return { call, p };
    };

    const a = await start();
    const { sessionId } = (
      await a.call("session/new", { cwd: home, mcpServers: [] })
    ).result;
    const send = (text, approve = false) =>
      a.call(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text }] },
        approve,
      );

    assert.match((await send("/mc issue ABC-2", true)).updates.join(""), /enabled/);
    // No permission prompt should be required for auto-previewing verified image attachments
    const turn = await send("Verify UI");
    const out = turn.updates.join("");

    // Fix 1: Remote container image Read has NO local locations / rawInput.path
    const imgCall = turn.toolEvents.find(
      (e) => e.sessionUpdate === "tool_call" && e.toolCallId === "call-read-img",
    );
    assert.ok(imgCall);
    assert.equal(imgCall.kind, "read");
    assert.equal(imgCall.title, "Read · evidence/b/tc02-table.png");
    assert.equal(imgCall.locations, undefined);
    assert.equal(imgCall.rawInput?.path, undefined);
    assert.equal(imgCall.rawInput?.remotePath, "evidence/b/tc02-table.png");

    // Non-image Read still carries locations
    const codeCall = turn.toolEvents.find(
      (e) => e.sessionUpdate === "tool_call" && e.toolCallId === "call-read-code",
    );
    assert.ok(codeCall);
    assert.deepEqual(codeCall.locations, [
      { path: "/home/multica/workspaces/sit-abc/src/index.ts" },
    ]);

    // Fix 2: Real PNG auto-downloaded and rendered inline; text not duplicated
    assert.equal(out.split("All 6 TCs passed.").length, 2);
    const imgMatch = out.match(/!\[tc02-revisit-bars\.png\]\((.+tc02-revisit-bars\.png)\)/);
    assert.ok(imgMatch, `expected inline markdown image in:\n${out}`);
    assert.deepEqual(readFileSync(imgMatch[1]), fakePng);
    assert.equal(pngDownloads, 1);

    // Invalid PNG bytes & non-image files fall back safely to download cards
    assert.match(out, /corrupt\.png[\s\S]*mc: download att-bad/);
    assert.doesNotMatch(out, /!\[corrupt\.png\]/);
    assert.match(out, /report\.md[\s\S]*mc: download att-md/);

    // /mc files reuses cached PNG preview without re-downloading
    const filesOut = (await send("/mc files")).updates.join("");
    assert.ok(filesOut.includes(imgMatch[0]));
    assert.equal(pngDownloads, 1);
    assert.match(filesOut, /report\.md/);
  },
);
