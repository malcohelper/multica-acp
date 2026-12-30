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
        assert.equal(JSON.parse(body).agent_id, "a");
        return reply({ id: "chat" });
      }
      if (req.url === "/api/issues/ABC-1" || req.url === "/api/issues/iss")
        return reply({
          id: "iss",
          identifier: "ABC-1",
          title: "Fix",
          status: "todo",
        });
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
      if (req.url === "/api/tasks/run/messages")
        return reply([
          { task_id: "run", seq: 1, type: "thinking", content: "hidden" },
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
        ["dist/cli.js", "serve", "--agent", "Test"],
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
          if (msg.id === n) return { ...msg, updates };
          updates.push(msg.params.update.content.text);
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
    assert.deepEqual(
      (await a.call("session/prompt", prompt("hello"))).updates,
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
    assert.equal((await run("mc: files")).updates.join(""), saved);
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
    assert.match((await run("/mc runs")).updates[0], /abc · running/);
    assert.match((await run("/mc usage")).updates[0], /output 2/);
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
    assert.match((await run("/mc status")).updates[0], /context 2 files/);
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
    assert.match((await run("/mc status")).updates[0], /context 0 files/);

    assert.match(
      (
        await run(
          "<t3_code_instructions>local rules</t3_code_instructions>\n<user_request>\nmc: status\n</user_request>\n<runtime_info>acpRegistry</runtime_info>",
        )
      ).updates[0],
      /context 0 files/,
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
      /handoff off/,
    );
    const denied = await b.call("session/prompt", prompt("deny"));
    assert.match(denied.error.message, /403/);
    assert.doesNotMatch(JSON.stringify(denied), /private server data/);
    const wait = b.call("session/prompt", prompt("stop"));
    await new Promise((r) => setTimeout(r, 200));
    b.write("session/cancel", { sessionId });
    assert.equal((await wait).result.stopReason, "cancelled");
    assert.equal(sends, 6);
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
          ["dist/cli.js", "serve", "--agent", "Test"],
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
            updates.push(msg.params.update.content.text);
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
  "creates remote chat lazily so empty probes and local commands create zero chats",
  { timeout: 15000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "multica-lazy-"));
    let created = 0;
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
      if (rest === "pending-task") return reply({});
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

    const start = async () => {
      const p = spawn(
        process.execPath,
        ["dist/cli.js", "serve", "--agent", "Test"],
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
          updates.push(msg.params.update.content.text);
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
    assert.match((await ask(b, "again")).updates.join(""), /ok from lazy-1/);
    assert.equal(created, 1);
  },
);
