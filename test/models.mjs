import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import {
  MODEL_CONFIG_ID,
  buildModelConfigOptions,
  matchWorkspace,
  parseCliArgs,
  pickDefaultAgent,
  resolveInitialAgent,
  sortAgents,
} from "../dist/models.js";

test("parseCliArgs parses workspace and subcommands and rejects invalid flags", () => {
  assert.deepEqual(parseCliArgs([]), {
    command: "serve",
    workspace: undefined,
  });
  assert.deepEqual(parseCliArgs(["mcp", "--workspace", "sit"]), {command:"mcp", workspace:"sit"});
  assert.deepEqual(parseCliArgs(["workspaces"]), {
    command: "workspaces",
    workspace: undefined,
  });
  assert.deepEqual(parseCliArgs(["serve", "--workspace", "sit"]), {
    command: "serve",
    workspace: "sit",
  });
  assert.deepEqual(parseCliArgs(["serve", "-w", "sit"]), {
    command: "serve",
    workspace: "sit",
  });
  assert.deepEqual(parseCliArgs(["agents", "--workspace", "ws-1"]), {
    command: "agents",
    workspace: "ws-1",
  });
  assert.throws(() => parseCliArgs(["setup"]));
  assert.throws(() => parseCliArgs(["serve", "--agent", "AAP-DEV"]));
  assert.throws(() => parseCliArgs(["workspaces", "--workspace", "sit"]));
  assert.throws(() => parseCliArgs(["serve", "--workspace"]));
  assert.throws(() =>
    parseCliArgs(["serve", "--workspace", "a", "--workspace", "b"]),
  );
  assert.throws(() => parseCliArgs(["serve", "--unknown", "x"]));
});

test("matchWorkspace, sortAgents, pickDefaultAgent and resolveInitialAgent follow ACP rules", () => {
  const workspaces = [
    { id: "ws-1", slug: "sit", name: "SIT" },
    { id: "ws-2", slug: "parking-lot", name: "Parking Lot" },
  ];
  assert.equal(matchWorkspace(workspaces, "sit")?.id, "ws-1");
  assert.equal(matchWorkspace(workspaces, "ws-2")?.id, "ws-2");
  assert.equal(matchWorkspace(workspaces, "parking lot")?.id, "ws-2");
  assert.equal(matchWorkspace(workspaces, "missing"), undefined);

  const agents = sortAgents([
    { id: "a3", name: "SIT-AgentOps", runtime_availability: "online" },
    { id: "a1", name: "AAP-BA", runtime_availability: "offline" },
    { id: "a2", name: "AAP-DEV", runtime_availability: "online" },
  ]);
  assert.deepEqual(
    agents.map((a) => a.name),
    ["AAP-BA", "AAP-DEV", "SIT-AgentOps"],
  );
  // Default prefers online agent when no saved preference
  assert.equal(pickDefaultAgent(agents).id, "a2");
  assert.equal(pickDefaultAgent(agents, "SIT-AgentOps").id, "a3");
  assert.equal(pickDefaultAgent(agents, "a1").id, "a1");

  const opts = buildModelConfigOptions(agents, agents[1]);
  assert.equal(opts.length, 1);
  assert.equal(opts[0].id, MODEL_CONFIG_ID);
  assert.equal(opts[0].category, "model");
  assert.equal(opts[0].type, "select");
  assert.equal(opts[0].currentValue, "a2");
  assert.deepEqual(
    opts[0].options.map((o) => o.name),
    ["AAP-BA", "AAP-DEV", "SIT-AgentOps"],
  );

  // Initial config options: valid applies, unknown ignored, duplicate rejected
  assert.equal(
    resolveInitialAgent(agents, agents[1], [
      { configId: "unknown", value: "foo" },
      { configId: "model", value: "a3" },
    ]).id,
    "a3",
  );
  assert.equal(
    resolveInitialAgent(agents, agents[1], [
      { configId: "model", value: "does-not-exist" },
    ]).id,
    "a2",
  );
  assert.throws(
    () =>
      resolveInitialAgent(agents, agents[1], [
        { configId: "model", value: "a1" },
        { configId: "model", value: "a3" },
      ]),
    (err) => err?.code === -32602,
  );
});

test(
  "workspace provider exposes all agents as ACP models and supports switching per session",
  { timeout: 15000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "multica-models-"));
    const createdChats = [];
    const messagesByChat = new Map();
    const server = createServer(async (req, res) => {
      if (req.url?.startsWith("/ws?")) {
        res.statusCode = 404;
        return res.end();
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      const reply = (x) => res.end(JSON.stringify(x));
      if (req.url === "/api/workspaces") {
        return reply([
          { id: "ws-sit", slug: "sit", name: "SIT" },
          { id: "ws-other", slug: "other", name: "Other" },
        ]);
      }
      assert.equal(req.headers["x-workspace-id"], "ws-sit");
      if (req.url === "/api/agents") {
        return reply([
          { id: "a-ops", name: "SIT-AgentOps", runtime_availability: "online" },
          { id: "a-dev", name: "AAP-DEV", runtime_availability: "online" },
          { id: "a-qc", name: "AAP-QC", runtime_availability: "offline" },
        ]);
      }
      if (req.url === "/api/chat/sessions") {
        const { agent_id } = JSON.parse(body);
        const chatId = `chat-${agent_id}-${createdChats.length + 1}`;
        createdChats.push({ chatId, agent_id });
        messagesByChat.set(chatId, []);
        return reply({ id: chatId });
      }
      const pendingMatch = req.url?.match(
        /^\/api\/chat\/sessions\/([\w-]+)\/pending-task$/,
      );
      if (pendingMatch) return reply({});
      const msgMatch = req.url?.match(
        /^\/api\/chat\/sessions\/([\w-]+)\/messages$/,
      );
      if (msgMatch) {
        const chatId = msgMatch[1];
        const chatInfo = createdChats.find((c) => c.chatId === chatId);
        if (req.method === "POST") {
          const { content } = JSON.parse(body);
          const taskId = `task-${chatId}-${messagesByChat.get(chatId).length + 1}`;
          messagesByChat.get(chatId).push(
            { id: `u-${taskId}`, role: "user", content, task_id: taskId },
            {
              id: `r-${taskId}`,
              role: "assistant",
              content: `reply-from-${chatInfo.agent_id}:${content}`,
              task_id: taskId,
            },
          );
          return reply({ task_id: taskId, message_id: `u-${taskId}` });
        }
        return reply(messagesByChat.get(chatId) ?? []);
      }
      const usageMatch = req.url?.match(/^\/api\/tasks\/([\w-]+)\/usage$/);
      if (usageMatch) return reply({ usage: [] });
      const chunksMatch = req.url?.match(/^\/api\/tasks\/([\w-]+)\/messages/);
      if (chunksMatch) return reply([]);
      if (req.url === "/api/issues/SIT-1") {
        return reply({
          id: "iss-1",
          identifier: "SIT-1",
          title: "Test issue",
          assignee_type: "agent",
          assignee_id: "a-qc",
          status_category: "todo",
          workspace_id: "ws-sit",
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
      rmSync(home, { recursive: true, force: true });
    });

    const start = async () => {
      const p = spawn(
        process.execPath,
        ["dist/cli.js", "serve", "--workspace", "sit"],
        {
          env: {
            ...process.env,
            MULTICA_ACP_CONFIG: join(home, "none"),
            MULTICA_TOKEN: "test-only",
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
      assert.deepEqual(init.result.agentCapabilities.sessionCapabilities, {
        resume: {},
        options: {},
      });
      return { call, p };
    };

    const a = await start();
    // 1. session/options previews all workspace agents sorted alphabetically
    const preview = await a.call("session/options", { cwd: home });
    const modelOpt = preview.result.configOptions.find(
      (o) => o.category === "model",
    );
    assert.ok(modelOpt);
    assert.equal(modelOpt.currentValue, "a-dev");
    assert.deepEqual(
      modelOpt.options.map((o) => [o.value, o.name]),
      [
        ["a-dev", "AAP-DEV"],
        ["a-qc", "AAP-QC"],
        ["a-ops", "SIT-AgentOps"],
      ],
    );
    assert.equal(createdChats.length, 0);

    // 2. session/new honors initial model configOption without creating remote chat yet
    const created = await a.call("session/new", {
      cwd: home,
      mcpServers: [],
      configOptions: [{ configId: "model", value: "a-qc" }],
    });
    const sid = created.result.sessionId;
    assert.equal(created.result.configOptions[0].currentValue, "a-qc");
    assert.equal(createdChats.length, 0);

    // 3. First prompt routes to AAP-QC and creates chat for a-qc
    const turn1 = await a.call("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "hi qc" }],
    });
    assert.match(turn1.texts.join(""), /reply-from-a-qc:hi qc/);
    assert.equal(createdChats.length, 1);
    assert.equal(createdChats[0].agent_id, "a-qc");

    // 4. Switch model to AAP-DEV via session/set_config_option (lazy chat)
    const switched = await a.call("session/set_config_option", {
      sessionId: sid,
      configId: "model",
      value: "a-dev",
    });
    assert.equal(switched.result.configOptions[0].currentValue, "a-dev");
    assert.equal(createdChats.length, 1);

    // 5. Prompt now routes to AAP-DEV
    const turn2 = await a.call("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "hi dev" }],
    });
    assert.match(turn2.texts.join(""), /reply-from-a-dev:hi dev/);
    assert.equal(createdChats.length, 2);
    assert.equal(createdChats[1].agent_id, "a-dev");

    // 6. Switch back to AAP-QC via legacy session/set_model -> reuses original chat-a-qc
    const back = await a.call("session/set_model", {
      sessionId: sid,
      modelId: "a-qc",
    });
    assert.equal(back.error, undefined);
    const turn3 = await a.call("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "again qc" }],
    });
    assert.match(turn3.texts.join(""), /reply-from-a-qc:again qc/);
    assert.equal(createdChats.length, 2);

    // 7. Switching agent while bound to an issue is blocked
    await a.call(
      "session/prompt",
      { sessionId: sid, prompt: [{ type: "text", text: "/mc:issue SIT-1" }] },
      true,
    );
    const blocked = await a.call("session/set_config_option", {
      sessionId: sid,
      configId: "model",
      value: "a-dev",
    });
    assert.ok(blocked.error);
    await a.call("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "/mc:chat" }],
    });

    // 8. Restart and session/load restores active agent and returns configOptions
    a.p.stdin.end();
    await once(a.p, "exit");
    const b = await start();
    const loaded = await b.call("session/load", {
      sessionId: sid,
      cwd: home,
      mcpServers: [],
    });
    assert.equal(loaded.result.configOptions[0].currentValue, "a-qc");
    const status = await b.call("session/prompt", {
      sessionId: sid,
      prompt: [{ type: "text", text: "/mc:status" }],
    });
    assert.match(status.texts.join(""), /### 🔴 AAP-QC · offline/);
  },
);
