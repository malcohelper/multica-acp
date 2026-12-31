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
  CHAT_COMMANDS,
  ISSUE_COMMANDS,
  commandsForMode,
  normalizeCommand,
  isCommandText,
} from "../dist/commands.js";

test("command catalog has unique names, non-empty descriptions and valid hints", () => {
  for (const list of [CHAT_COMMANDS, ISSUE_COMMANDS]) {
    const names = new Set();
    for (const cmd of list) {
      assert.match(cmd.name, /^mc(?::[a-z]+)?$/);
      assert.ok(!names.has(cmd.name), `duplicate command ${cmd.name}`);
      names.add(cmd.name);
      assert.ok(cmd.description.trim().length > 5);
      if (cmd.input) assert.ok(cmd.input.hint.trim().length > 0);
    }
  }
  assert.ok(commandsForMode(false).some((c) => c.name === "mc:handoff"));
  assert.ok(commandsForMode(true).some((c) => c.name === "mc:resume"));
  assert.ok(!commandsForMode(true).some((c) => c.name === "mc:handoff"));
});

test("normalizeCommand maps /mc:<cmd>, /mc <cmd>, and mc: <cmd> consistently", () => {
  assert.equal(normalizeCommand("/mc:status"), "/mc status");
  assert.equal(normalizeCommand("/mc:status "), "/mc status ");
  assert.equal(normalizeCommand("/mc:issue ABC-1"), "/mc issue ABC-1");
  assert.equal(
    normalizeCommand("/mc:file a.ts b.ts\nFix bug"),
    "/mc file a.ts b.ts\nFix bug",
  );
  assert.equal(normalizeCommand("mc: status"), "/mc status");
  assert.equal(normalizeCommand("/mc status"), "/mc status");
  assert.equal(normalizeCommand("/mc"), "/mc");
  assert.equal(normalizeCommand("mc:forget"), "mc:forget");
  assert.equal(normalizeCommand("/mcx"), "/mcx");
  assert.equal(isCommandText("/mc:status"), true);
  assert.equal(isCommandText("/mc:issue ABC-1"), true);
  assert.equal(isCommandText("/mc status"), true);
  assert.equal(isCommandText("mc: status"), true);
  assert.equal(isCommandText("mc:forget"), false);
  assert.equal(isCommandText("/mcx"), false);
});

test(
  "ACP emits available_commands_update on session/new, load, resume and Chat/Issue mode switches",
  { timeout: 15000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "multica-cmds-"));
    const server = createServer((req, res) => {
      if (req.url?.startsWith("/ws?")) {
        res.statusCode = 404;
        return res.end();
      }
      if (req.url === "/api/agents")
        return res.end(JSON.stringify([{ id: "a", name: "Test" }]));
      if (req.url === "/api/issues/DEV-9")
        return res.end(
          JSON.stringify({
            id: "iss-9",
            identifier: "DEV-9",
            title: "Slash test",
            assignee_type: "agent",
            assignee_id: "a",
            status_category: "todo",
            workspace_id: "workspace",
            status: "todo",
          }),
        );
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
      const commandEvents = [];
      const readNext = async () => JSON.parse((await lines.next()).value);
      let n = 0;

      async function call(method, params, approve = false) {
        const id = ++n;
        p.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n",
        );
        const texts = [];
        const cmdUpdates = [], tools = [];
        for (;;) {
          const msg = await readNext();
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
          if (msg.id === id) return { ...msg, texts, cmdUpdates, tools };
          const upd = msg.params?.update;
          if (upd?.toolCallId) tools.push(upd);
          if (upd?.sessionUpdate === "available_commands_update") {
            commandEvents.push({
              sessionId: msg.params.sessionId,
              commands: upd.availableCommands,
            });
            cmdUpdates.push(upd.availableCommands);
          } else if (upd?.content?.text) {
            texts.push(upd.content.text);
          }
        }
      }

      async function nextCommandUpdate() {
        for (;;) {
          const msg = await readNext();
          if (
            msg.method === "session/update" &&
            msg.params?.update?.sessionUpdate === "available_commands_update"
          ) {
            return {
              sessionId: msg.params.sessionId,
              commands: msg.params.update.availableCommands,
            };
          }
        }
      }

      await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      return { call, nextCommandUpdate, commandEvents, p };
    };

    const a = await start();
    // 1. session/new responds FIRST, then emits available_commands_update
    const created = await a.call("session/new", { cwd: home, mcpServers: [{
      name:"demo",command:process.execPath,args:[join(process.cwd(),"test/fixtures/local-server.mjs")],
      env:[{name:"PRIVATE_ENV",value:"KEEP_LOCAL"}],
    }] });
    const sessionId = created.result.sessionId;
    assert.equal(
      created.cmdUpdates.length,
      0,
      "available_commands_update must arrive after session/new response",
    );
    const initial = await a.nextCommandUpdate();
    assert.equal(initial.sessionId, sessionId);
    assert.ok(initial.commands.some((c) => c.name === "mc:status"));
    assert.ok(initial.commands.some((c) => c.name === "mc:handoff"));
    assert.ok(
      initial.commands.find((c) => c.name === "mc:issue")?.input?.hint ===
        "ISSUE-KEY",
    );

    const local = (text,approve=false)=>a.call("session/prompt",{sessionId,prompt:[{type:"text",text}]},approve);
    assert.match((await local("/mc:local")).texts.join(""),/git-status/);
    assert.match((await local("/mc:expose")).texts.join(""),/demo .*Off/);
    assert.ok((await local("/mc:expose demo on")).error);
    assert.match((await local("/mc:expose demo on",true)).texts.join(""),/demo · on/);
    assert.match((await local("/mc:local demo",true)).texts.join(""),/inputSchema/);
    const echo=await local('/mc:local demo\n{"tool":"echo","arguments":{"text":"via session"}}',true);
    assert.match(echo.texts.join(""),/via session/);
    assert.doesNotMatch(JSON.stringify(echo),/KEEP_LOCAL/);
    await local("/mc:expose demo off");
    assert.doesNotMatch((await local("/mc:local")).texts.join(""),/demo/);
    assert.ok((await local("/mc:local git-status")).error);
    const {execFileSync}=await import("node:child_process");
    execFileSync("git",["init","-q",home]);
    assert.match((await local("/mc:local git-status",true)).texts.join(""),/Local only.*##/s);

    // 2. Colon slash syntax works end-to-end (including trailing whitespace)
    const statusTurn = await a.call("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "/mc:status " }],
    });
    assert.match(statusTurn.texts.join(""), /Test/);

    assert.deepEqual(statusTurn.tools.map(t => t.status), ["in_progress", "completed"]);
    assert.equal(statusTurn.tools[0].toolCallId, statusTurn.tools[1].toolCallId);
    assert.equal(statusTurn.tools[0].rawInput.command, "/mc:status");
    const help = await a.call("session/prompt", {
      sessionId, prompt: [{type:"text", text:"/mc "}],
    });
    assert.equal(help.cmdUpdates[0].length, CHAT_COMMANDS.length);
    assert.match(help.texts.join(""), /Show agent status/);
    const bad = await a.call("session/prompt", {
      sessionId, prompt: [{type:"text", text:"/mc:sync PRIVATE_ARG"}],
    });
    assert.deepEqual(bad.tools.map(t => t.status), ["in_progress", "failed"]);
    assert.doesNotMatch(JSON.stringify(bad.tools), /PRIVATE_ARG/);
    const failed = await a.call("session/prompt", {
      sessionId, prompt: [{type:"text", text:"/mc:apply"}],
    });
    assert.ok(failed.error);
    assert.match(failed.texts.join(""), /Failed.*mc:review/s);
    assert.equal(failed.tools.at(-1).rawOutput.exitCode, 1);
    assert.equal(statusTurn.tools.at(-1).rawOutput.exitCode, 0);
    assert.match(statusTurn.texts.join(""), /✅ \/mc:status +Success/);
    assert.match(statusTurn.texts.join(""), /\| Mode \| Chat \|/);
    assert.equal(failed.tools.at(-1).status, "failed");

    // 3. Switching into Issue Mode via /mc:issue updates availableCommands
    const enterIssue = await a.call(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: "/mc:issue DEV-9" }] },
      true,
    );
    assert.match(enterIssue.texts.join(""), /Issue Mode enabled/);
    assert.equal(enterIssue.cmdUpdates.length, 1);
    assert.ok(enterIssue.cmdUpdates[0].some((c) => c.name === "mc:resume"));
    assert.ok(!enterIssue.cmdUpdates[0].some((c) => c.name === "mc:handoff"));

    // 4. Bare /mc in Issue Mode returns Issue Mode command list without error
    const issueHelp = await a.call("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "/mc" }],
    });
    assert.equal(issueHelp.error, undefined);
    assert.match(issueHelp.texts.join(""), /\/mc:resume/);

    // 5. Restart and session/load emits Issue Mode commands
    a.p.stdin.end();
    await once(a.p, "exit");
    const b = await start();
    const loaded = await b.call("session/load", {
      sessionId,
      cwd: home,
      mcpServers: [],
    });
    assert.equal(loaded.cmdUpdates.length, 1);
    assert.ok(loaded.cmdUpdates[0].some((c) => c.name === "mc:steer"));

    // 6. Switching back to Chat Mode via /mc:chat updates availableCommands
    const exitIssue = await b.call("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "/mc:chat" }],
    });
    assert.match(exitIssue.texts.join(""), /Chat Mode/);
    assert.equal(exitIssue.cmdUpdates.length, 1);
    assert.ok(exitIssue.cmdUpdates[0].some((c) => c.name === "mc:handoff"));

    // 7. Restart and session/resume emits Chat Mode commands after response
    b.p.stdin.end();
    await once(b.p, "exit");
    const c = await start();
    const resumed = await c.call("session/resume", {
      sessionId,
      cwd: home,
      mcpServers: [],
    });
    assert.equal(resumed.cmdUpdates.length, 0);
    const afterResume = await c.nextCommandUpdate();
    assert.equal(afterResume.sessionId, sessionId);
    assert.ok(afterResume.commands.some((cmd) => cmd.name === "mc:handoff"));
  },
);
