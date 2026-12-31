import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import {
  VERSION,
  compareSemver,
  formatStaleVersionNotice,
  inspectAdapterVersion,
} from "../dist/version.js";

test("compareSemver and inspectAdapterVersion handle current, older, and newer versions", () => {
  assert.equal(compareSemver("0.8.6", "0.8.6"), 0);
  assert.equal(compareSemver("0.8.7", "0.8.6"), 1);
  assert.equal(compareSemver("0.9.0", "0.8.9"), 1);
  assert.equal(compareSemver("1.0.0", "0.99.99"), 1);
  assert.equal(compareSemver("0.8.5", "0.8.6"), -1);
  assert.equal(compareSemver("0.8.6", "0.8.6-beta.1"), 1);

  const current = inspectAdapterVersion("0.8.6", "0.8.6");
  assert.equal(current.outdated, false);
  assert.equal(current.label, "v0.8.6");
  assert.equal(formatStaleVersionNotice(current), "");

  const olderOnDisk = inspectAdapterVersion("0.8.6", "0.8.5");
  assert.equal(olderOnDisk.outdated, false);
  assert.equal(olderOnDisk.label, "v0.8.6");

  const stale = inspectAdapterVersion("0.8.6", "0.8.7");
  assert.equal(stale.outdated, true);
  assert.match(stale.label, /v0\.8\.6 running.*v0\.8\.7 installed/);
  assert.match(
    formatStaleVersionNotice(stale),
    /Adapter update installed \(`v0\.8\.7`\)/,
  );
});

test(
  "running adapter detects live symlink/package upgrade on disk in Chat Mode and Issue Mode without restarting",
  { timeout: 15000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "multica-ver-live-"));
    const home = join(root, "home");
    const binDir = join(root, "bin");
    const v1Dir = join(root, "lib-v1");
    const v2Dir = join(root, "lib-v2");
    mkdirSync(home, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(v1Dir, { recursive: true });
    mkdirSync(v2Dir, { recursive: true });

    // Install simulated global layout: bin/multica-acp -> ../lib-v1/dist/cli.js
    // Link node_modules from workspace so @agentclientprotocol/sdk resolves cleanly.
    symlinkSync(
      join(process.cwd(), "node_modules"),
      join(v1Dir, "node_modules"),
    );
    symlinkSync(
      join(process.cwd(), "node_modules"),
      join(v2Dir, "node_modules"),
    );
    cpSync(join(process.cwd(), "dist"), join(v1Dir, "dist"), {
      recursive: true,
    });
    cpSync(join(process.cwd(), "dist"), join(v2Dir, "dist"), {
      recursive: true,
    });
    writeFileSync(
      join(v1Dir, "package.json"),
      JSON.stringify({ name: "multica-acp", type: "module", version: VERSION }),
    );
    writeFileSync(
      join(v2Dir, "package.json"),
      JSON.stringify({ name: "multica-acp", type: "module", version: "9.9.0" }),
    );
    const binLink = join(binDir, "multica-acp");
    symlinkSync("../lib-v1/dist/cli.js", binLink);

    let chatTurns = 0;
    const server = createServer(async (req, res) => {
      if (req.url?.startsWith("/ws?")) {
        res.statusCode = 404;
        return res.end();
      }
      for await (const _ of req) {
        // consume request body
      }
      const reply = (x) => res.end(JSON.stringify(x));
      if (req.url === "/api/agents")
        return reply([
          { id: "a", name: "TestAgent", runtime_availability: "online" },
        ]);
      if (req.url === "/api/chat/sessions") return reply({ id: "chat-1" });
      if (req.url === "/api/chat/sessions/chat-1/pending-task")
        return reply({});
      if (req.url === "/api/chat/sessions/chat-1/messages") {
        if (req.method === "POST") {
          const n = ++chatTurns;
          return reply({ task_id: `t-${n}`, message_id: `m-${n}` });
        }
        return reply([
          {
            id: `r-${chatTurns}`,
            role: "assistant",
            content: `reply-${chatTurns}`,
            task_id: `t-${chatTurns}`,
          },
        ]);
      }
      if (req.url?.startsWith("/api/tasks/")) {
        if (req.url.endsWith("/usage")) return reply({ usage: [] });
        return reply([]);
      }
      if (req.url === "/api/issues/VER-1") {
        return reply({
          id: "iss-1",
          identifier: "VER-1",
          title: "Version check",
          assignee_type: "agent",
          assignee_id: "a",
          status_category: "todo",
          workspace_id: "workspace",
          status: "todo",
        });
      }
      res.statusCode = 404;
      res.end("{}");
    });
    server.on("upgrade", (_req, socket) => {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.close();
      rmSync(root, { recursive: true, force: true });
    });

    // Launch via the bin symlink just like T3 Code does!
    const p = spawn(process.execPath, [binLink, "serve"], {
      env: {
        ...process.env,
        MULTICA_ACP_CONFIG: join(home, "none"),
        MULTICA_TOKEN: "test-only",
        MULTICA_WORKSPACE_ID: "workspace",
        MULTICA_SERVER_URL: "http://127.0.0.1:" + server.address().port,
        MULTICA_ACP_HOME: home,
      },
    });
    t.after(() => p.kill());
    const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
    let n = 0;
    async function call(method, params, approve = false) {
      const id = ++n;
      p.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n",
      );
      const texts = [];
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
        if (msg.id === id) return { ...msg, texts };
        if (msg.params?.update?.content?.text)
          texts.push(msg.params.update.content.text);
      }
    }

    const init = await call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    assert.deepEqual(init.result.agentInfo, {
      name: "multica-acp",
      title: "Multica ACP",
      version: VERSION,
    });

    const { sessionId } = (
      await call("session/new", { cwd: home, mcpServers: [] })
    ).result;

    // 1. Before upgrade: /mc:status shows running version without stale warning
    const statusBefore = (
      await call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/mc:status" }],
      })
    ).texts.join("");
    assert.match(
      statusBefore,
      new RegExp(`\\| Adapter \\| v${VERSION.replace(/\./g, "\\.")} \\|`),
    );
    assert.doesNotMatch(statusBefore, /Adapter update installed/);

    // 2. Simulate `npm install -g multica-acp@9.9.0` repointing bin symlink while process runs!
    unlinkSync(binLink);
    symlinkSync("../lib-v2/dist/cli.js", binLink);

    // 3. Next ordinary chat message warns ONCE about v9.9.0 installed on disk
    const turn1 = (
      await call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "hello 1" }],
      })
    ).texts.join("");
    assert.match(turn1, /Adapter update installed \(`v9\.9\.0`\)/);
    assert.match(turn1, /reply-1/);

    // 4. Subsequent chat message does NOT spam the warning again for the same version
    const turn2 = (
      await call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "hello 2" }],
      })
    ).texts.join("");
    assert.doesNotMatch(turn2, /Adapter update installed/);
    assert.match(turn2, /reply-2/);

    // 5. /mc:status ALWAYS shows the stale adapter status row + warning callout
    const statusAfter = (
      await call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/mc:status" }],
      })
    ).texts.join("");
    assert.match(statusAfter, /v9\.9\.0 installed — restart T3 Code/);
    assert.match(statusAfter, /Adapter update installed \(`v9\.9\.0`\)/);

    // 6. Issue Mode /mc:status also shows the stale adapter status row + warning callout
    await call(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: "/mc:issue VER-1" }] },
      true,
    );
    const issueStatus = (
      await call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/mc:status" }],
      })
    ).texts.join("");
    assert.match(issueStatus, /### Issue Mode/);
    assert.match(issueStatus, /v9\.9\.0 installed — restart T3 Code/);
    assert.match(issueStatus, /Adapter update installed \(`v9\.9\.0`\)/);
  },
);

test("compare prerelease identifiers numerically and in ASCII order", () => {
  assert.equal(compareSemver("1.0.0-rc.10", "1.0.0-rc.2"), 1);
  assert.equal(compareSemver("1.0.0-rc", "1.0.0-rc.1"), -1);
  assert.equal(compareSemver("1.0.0-1", "1.0.0-alpha"), -1);
  assert.equal(compareSemver("1.0.0-A", "1.0.0-a"), -1);
});
