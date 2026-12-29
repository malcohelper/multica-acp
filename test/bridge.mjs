import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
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
    let sends = 0;
    const server = createServer(async (req, res) => {
      assert.equal(req.headers.authorization, "Bearer test-only");
      assert.equal(req.headers["x-workspace-id"], "workspace");
      const reply = (x) => res.end(JSON.stringify(x));
      let body = "";
      for await (const part of req) body += part;
      if (req.url === "/api/agents") return reply([{ id: "a", name: "Test" }]);
      if (req.url === "/api/chat/sessions") {
        assert.equal(JSON.parse(body).agent_id, "a");
        return reply({ id: "chat" });
      }
      if (req.url === "/api/chat/sessions/chat/pending-task") return reply({});
      assert.equal(req.url, "/api/chat/sessions/chat/messages");
      if (req.method === "POST") {
        sends++;
        if (JSON.parse(body).content === "deny") {
          res.statusCode = 403;
          return reply({ error: "private server data" });
        }
        return reply({ task_id: "run", message_id: "input" });
      }
      reply([
        { id: "input", role: "user", content: "hello", task_id: "run" },
        {
          id: "old",
          role: "assistant",
          content: "unrelated",
          task_id: "previous",
        },
        { id: "new", role: "assistant", content: "answer", task_id: "run" },
      ]);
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
      async function call(method, params) {
        write(method, params, ++n);
        const updates = [];
        for (;;) {
          const msg = JSON.parse((await lines.next()).value);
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
      ["answer"],
    );
    a.p.stdin.end();
    await once(a.p, "exit");
    const b = await start();
    assert.ok(
      (await b.call("session/load", { ...opts, cwd: "/other", sessionId }))
        .error,
    );
    assert.deepEqual(
      (await b.call("session/load", { ...opts, sessionId })).updates,
      ["hello", "unrelated", "answer"],
    );
    assert.deepEqual(
      (await b.call("session/resume", { ...opts, sessionId })).updates,
      [],
    );
    const denied = await b.call("session/prompt", prompt("deny"));
    assert.match(denied.error.message, /403/);
    assert.doesNotMatch(JSON.stringify(denied), /private server data/);
    const wait = b.call("session/prompt", prompt("stop"));
    await new Promise((r) => setTimeout(r, 200));
    b.write("session/cancel", { sessionId });
    assert.equal((await wait).result.stopReason, "cancelled");
    assert.equal(sends, 3);
  },
);
