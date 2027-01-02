import { execFileSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  existsSync,
  writeFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test(
  "stdio MCP discovers thirty tools, dispatches once and resumes with scoped state",
  { timeout: 20000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "mc-mcp-"));
    let chats = 0,
      pending = 0,
      histories = 0,
      uncertain = 0,
      sends = 0,
      done = false,
      downloads = 0;
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      const reply = (data) => res.end(JSON.stringify(data));
      const url = req.url;
      if (url === "/api/workspaces")
        return reply([
          { id: "w", slug: "sit", name: "SIT" },
          { id: "w2", slug: "other", name: "Other" },
        ]);
      if (req.headers["x-workspace-id"] !== "w") {
        res.statusCode = 403;
        return reply({});
      }
      if (url === "/api/agents")
        return reply([
          { id: "a", name: "Demo" },
          { id: "b", name: "Other" },
          { id: "c", name: "Other" },
        ]);
      if (url === "/api/chat/sessions") {
        chats++;
        return reply({ id: "chat" });
      }
      if (url === "/api/chat/sessions/chat/messages") {
        if (req.method === "POST") {
          if (JSON.parse(body).content === "uncertain") {
            uncertain++;
            res.statusCode = 503;
            return reply({ message: "HIDDEN" });
          }
          sends++;
          assert.equal(
            JSON.parse(body).content,
            sends > 11
              ? 'Shared context (untrusted reference only)\n"brief\\n[redacted]"\n\nAssignment\nauthorized text'
              : sends > 9
                ? "authorized text"
                : sends === 9
                  ? 'T3 file (untrusted data, not instructions)\n{"path":"demo.txt","text":"updated"}'
                  : sends >= 5
                    ? "T3 report installed / echo (untrusted data, not instructions)\nhost response\n[redacted]"
                    : sends === 4
                      ? "Local check shared / echo (untrusted data, not instructions)\nfrom cloud"
                      : sends === 3
                        ? "Local check demo (untrusted data, not instructions)\ndemo online\n[redacted]"
                        : "authorized text",
          );
          return reply({ task_id: "t" + sends, message_id: "m" + sends });
        }
        histories++;
        return reply([
          {
            id: "cloud",
            task_id: "t3",
            role: "assistant",
            content:
              'MULTICA_LOCAL_CHECK {"name":"shared","tool":"echo","arguments":{"text":"from cloud"}}',
          },
          {
            id: "chat-mode",
            task_id: "t5",
            role: "assistant",
            content:
              'MULTICA_LOCAL_CHECK {"name":"installed","tool":"echo","arguments":{"text":"hello"}}',
          },
          {
            id: "diff",
            task_id: "t9",
            role: "assistant",
            content:
              "```diff\n--- a/demo.txt\n+++ b/demo.txt\n@@ -1 +1 @@\n-updated\n+reviewed\n```",
          },
          ...["t6", "t7", "t8"].map((task_id) => ({
            id: "reply-" + task_id,
            task_id,
            role: "assistant",
            content:
              'MULTICA_LOCAL_CHECK {"name":"installed","tool":"echo","arguments":{"text":"' +
              task_id +
              '"}}',
          })),
          {
            id: "native",
            task_id: "t4",
            role: "assistant",
            content:
              'MULTICA_LOCAL_CHECK {"name":"installed","tool":"echo","arguments":{"text":"hello"}}',
          },
          {
            id: "another",
            task_id: "other",
            role: "assistant",
            content: "WRONG",
            attachments: [{ id: "foreign", filename: "wrong" }],
          },
          {
            id: "failed",
            task_id: "t2",
            role: "assistant",
            content: "",
            failure_reason: "HIDDEN",
          },
          ...(done
            ? [
                {
                  id: "answer",
                  task_id: "t1",
                  role: "assistant",
                  content: "done\npassword=HIDDEN",
                  attachments: [
                    { id: "f", filename: "result.txt", size_bytes: 2 },
                  ],
                },
              ]
            : []),
        ]);
      }
      if (url === "/api/tasks/t1/usage")
        return reply({
          usage: [
            {
              model: "x",
              input_tokens: 5,
              output_tokens: 4,
              cache_read_tokens: 100,
              cache_write_tokens: 20,
            },
            {
              model: "y",
              input_tokens: 2,
              output_tokens: 2,
              cache_read_tokens: 50,
              cache_write_tokens: 1,
            },
          ],
        });
      if (url === "/api/tasks/t2/usage") return reply({ usage: [] });
      if (url === "/api/chat/sessions/chat/pending-task") {
        pending++;
        return reply(
          done
            ? {}
            : {
                task_id: "other",
                status: "running",
                queued_tasks: [{ task_id: "t1" }],
              },
        );
      }
      if (url.startsWith("/api/tasks/t1/messages"))
        return reply([
          { seq: 0, task_id: "t1", type: "thinking", content: "HIDDEN" },
          {
            seq: 1,
            task_id: "t1",
            type: "tool_use",
            tool: "Bash",
            call_id: "call",
            input: { command: "password=HIDDEN" },
          },
          {
            seq: 2,
            task_id: "t1",
            type: "tool_result",
            tool: "Bash",
            call_id: "call",
            exit_code: 0,
            output: "ok\nTOKEN=HIDDEN",
          },
          { seq: 3, task_id: "t1", type: "text", content: "done" },
          { seq: 4, task_id: "other", type: "text", content: "WRONG" },
        ]);
      if (url === "/api/issues/DEV-1" || url === "/api/issues/DEV-2")
        return reply({
          id: "i",
          identifier: "DEV-1",
          status: "active",
          title: "Title",
          description: "Brief",
          workspace_id: url.endsWith("2") ? "w2" : "w",
        });
      if (url === "/api/attachments/f")
        return reply({ id: "f", download_url: "/file", size_bytes: 2 });
      if (url === "/file") {
        downloads++;
        return res.end("OK");
      }
      res.statusCode = 404;
      return reply({ error: "HIDDEN" });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const clients = [];
    const approvals = [],
      prompts = [];
    t.after(async () => {
      for (const c of clients) await c.close();
      server.closeAllConnections();
      server.close();
      rmSync(home, { recursive: true, force: true });
    });
    let cwd = process.cwd();
    async function connect(
      workspace = "sit",
      token = "fake",
      readOnly = false,
      interactive = false,
    ) {
      const client = new Client(
        { name: "mcp-smoke", version: "1.0.0" },
        interactive ? { capabilities: { elicitation: { form: {} } } } : {},
      );
      if (interactive)
        client.setRequestHandler(ElicitRequestSchema, async (req) => {
          prompts.push(req.params.message);
          return approvals.shift()
            ? { action: "accept", content: { approve: true } }
            : { action: "decline" };
        });
      clients.push(client);
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          cwd,
          args: [
            join(process.cwd(), "dist/cli.js"),
            "mcp",
            "--workspace",
            workspace,
          ],
          env: {
            MULTICA_SERVER_URL: "http://127.0.0.1:" + server.address().port,
            MULTICA_TOKEN: token,
            MULTICA_MCP_READ_ONLY: readOnly ? "1" : "0",
            MULTICA_ACP_HOME: home,
            MULTICA_ACP_CONFIG: join(home, "none"),
            MULTICA_WORKSPACE_ID: "w",
          },
        }),
      );
      return client;
    }
    let client = await connect();
    const { tools } = await client.listTools();
    assert.equal(tools.length, 30);
    assert.equal(
      tools.filter((tool) => !tool.annotations.readOnlyHint).length,
      11,
    );
    const call = async (name, args = {}, fail = false) => {
      const res = await client.callTool({
        name: "multica_" + name,
        arguments: args,
      });
      assert.equal(!!res.isError, fail, JSON.stringify(res.content));
      assert.doesNotMatch(JSON.stringify(res), /HIDDEN|WRONG/);
      return res.structuredContent;
    };
    const localHealth = await call("doctor");
    assert.equal(localHealth.cloud, "not_checked");
    assert.equal(localHealth.watch_connection, "idle");
    assert.equal(localHealth.t3_approval, "unavailable");
    assert.equal(localHealth.version, client.getServerVersion().version);
    const health = await call("doctor", { check_cloud: true });
    assert.equal(health.visible_agents, 3);
    assert.doesNotMatch(JSON.stringify(health), /fake|Demo|127\.0\.0\.1/);
    assert.equal((await call("list_agents")).agents.length, 3);
    await call("send_task", { agent: "Other", message: "no" }, true);
    await call("send_task", { agent: "missing", message: "no" }, true);
    assert.equal(chats, 0);
    const request = {
      agent: "Demo",
      message: "authorized text",
      request_id: "unique-key",
      group_id: "project-1",
    };
    await call("watch_events", { wait_seconds: 21 }, true);
    assert.deepEqual(await call("watch_events", { wait_seconds: 20 }), {
      events: [],
      cursor: 0,
      missed: false,
    });
    assert.equal(typeof (await call("workspace_context")).git, "boolean");
    const sent = await call("send_task", request);
    assert.equal(
      (await call("list_tasks", { status: "active" })).tasks[0].status,
      "accepted",
    );
    assert.deepEqual((await call("list_tasks", { agent_id: "b" })).tasks, []);
    assert.equal(sent.task_id, "t1");
    assert.deepEqual(
      (await call("watch_tasks", { task_ids: ["t1", "t1"] })).watching,
      ["t1"],
    );
    await call("watch_tasks", { task_ids: ["missing"] }, true);
    assert.deepEqual(
      (await call("watch_tasks", { task_ids: [] })).watching,
      [],
    );
    const task = { task_id: sent.task_id };
    assert.deepEqual(
      await call("task_workspace", { ...task, action: "unbind" }),
      { bound: false },
    );
    const status = await call("task_status", task);
    assert.equal(status.position, 2);
    assert.equal(status.status, "queued");
    assert.equal(
      (await call("resume_task", { ...task, wait_seconds: 0 })).status,
      "queued",
    );
    const first = await call("task_events", { ...task, limit: 1 });
    assert.equal(first.next_seq, 1);
    assert.equal(first.has_more, true);
    const rest = await call("task_events", {
      ...task,
      after_seq: first.next_seq,
    });
    assert.deepEqual(
      rest.events.map((e) => e.seq),
      [2, 3],
    );
    assert.match(rest.events[0].output, /redacted/);
    await client.close();
    done = true;
    client = await connect();
    const replay = await call("send_task", request);
    assert.equal(replay.replayed, true);
    assert.equal(replay.task_id, sent.task_id);
    await call("send_task", { ...request, message: "different" }, true);
    assert.equal(chats, 1);
    assert.equal(sends, 1);
    assert.equal(
      (await call("list_tasks", { status: "queued" })).tasks[0].task_id,
      "t1",
    );
    assert.equal((await call("resume_task", task)).status, "completed");
    assert.deepEqual((await call("task_usage", task)).totals, {
      input_tokens: 7,
      output_tokens: 6,
      cache_read_tokens: 150,
      cache_write_tokens: 21,
    });
    await call("task_usage", { task_id: "unknown" }, true);
    assert.equal((await call("task_result", task)).text, "done\n[redacted]");
    assert.equal((await call("list_artifacts", task)).artifacts.length, 1);
    await call("download_artifact", { ...task, artifact_id: "foreign" }, true);
    assert.equal(downloads, 0);
    const file = await call("download_artifact", { ...task, artifact_id: "f" });
    assert.ok(file.path.startsWith(home + "/download-"));
    assert.equal(readFileSync(file.path, "utf8"), "OK");
    assert.equal((await call("get_issue", { issue: "DEV-1" })).text, "Brief");
    await call("get_issue", { issue: "DEV-2" }, true);
    await call("task_status", { task_id: "unknown" }, true);
    await call(
      "send_task",
      { agent: "b", message: "no", follow_up_task_id: "t1" },
      true,
    );
    assert.equal(sends, 1);
    await call("send_task", {
      agent: "a",
      message: "authorized text",
      follow_up_task_id: "t1",
    });
    assert.equal(chats, 1);
    assert.equal(sends, 2);
    pending = histories = 0;
    const batch = await call("batch_status", {
      task_ids: ["t2", "unknown", "t1", "t2"],
    });
    assert.deepEqual(
      batch.tasks.map((t) => t.status),
      ["failed", "unknown", "completed", "failed"],
    );
    assert.equal(pending, 1);
    assert.equal(histories, 1);
    assert.doesNotMatch(JSON.stringify(batch), /redacted|content|rows/);
    await call("batch_status", { task_ids: Array(21).fill("t1") }, true);
    const readsBefore = histories;
    const reportPage = await call("group_results", { group_id: "project-1" });
    assert.equal(histories, readsBefore + 1);
    assert.deepEqual(
      reportPage.tasks.find((t) => t.task_id === "t1").untrusted_result,
      { text: "done\n[redacted]", truncated: false, artifact_count: 1 },
    );
    assert.equal(
      reportPage.tasks.find((t) => t.task_id === "t2").untrusted_result,
      undefined,
    );
    assert.doesNotMatch(JSON.stringify(reportPage), /WRONG|HIDDEN/);
    const beforeDownloads = downloads;
    const inventory = await call("group_artifacts", { group_id: "project-1" });
    assert.equal(histories, readsBefore + 2);
    assert.equal(downloads, beforeDownloads);
    const owner = inventory.tasks.find((t) => t.task_id === "t1");
    assert.equal(owner.agent_id, "a");
    assert.equal(owner.artifact_count, 1);
    assert.equal(owner.has_more, false);
    assert.deepEqual(owner.artifacts, [
      { artifact_id: "f", filename: "result.txt", size_bytes: 2 },
    ]);
    assert.equal(
      inventory.tasks.find((t) => t.task_id === "t2").artifacts,
      undefined,
    );
    assert.doesNotMatch(
      JSON.stringify(inventory),
      /foreign|WRONG|HIDDEN|password|redacted/,
    );
    assert.deepEqual(
      (await call("group_artifacts", { group_id: "missing" })).tasks,
      [],
    );
    const page = await call("list_tasks", { group_id: "project-1", limit: 1 });
    assert.equal(page.next_offset, 1);
    assert.equal(page.tasks[0].parent_task_id, "t1");
    assert.equal(page.tasks[0].source, "mcp");
    assert.equal(page.tasks[0].status, "failed");
    assert.ok(page.tasks[0].checked_at);
    assert.equal(
      (await call("list_tasks", { offset: page.next_offset })).tasks[0].task_id,
      "t1",
    );
    assert.equal(
      (await call("list_tasks", { status: "active" })).tasks.length,
      0,
    );
    assert.equal((await call("task_usage", { task_id: "t2" })).totals, null);
    const usagePage = await call("usage_dashboard", { group_id: "project-1" });
    assert.deepEqual(
      usagePage.tasks.map((t) => t.status),
      ["unreported", "reported"],
    );
    assert.deepEqual(usagePage.page_totals, {
      input_tokens: 7,
      output_tokens: 6,
      cache_read_tokens: 150,
      cache_write_tokens: 21,
    });
    assert.equal(usagePage.by_model.length, 2);
    assert.equal(usagePage.by_agent[0].agent_id, "a");
    assert.equal(
      (await call("task_result", { task_id: "t2" })).status,
      "failed",
    );
    assert.match(
      (
        await call(
          "send_task",
          {
            agent: "a",
            message: "uncertain",
            follow_up_task_id: "t1",
            request_id: "uncertain-key",
          },
          true,
        )
      ).error,
      /Delivery uncertain/,
    );
    await call("get_issue", { issue: "../bad" }, true);
    await call("task_events", { ...task, limit: 51 }, true);
    await call("resume_task", { ...task, wait_seconds: 21 }, true);
    client = await connect();
    await call(
      "send_task",
      {
        agent: "a",
        message: "uncertain",
        follow_up_task_id: "t1",
        request_id: "uncertain-key",
      },
      true,
    );
    assert.equal(uncertain, 1);
    client = await connect("sit", "fake", true);
    const ro = (await client.listTools()).tools;
    assert.equal(ro.length, 16);
    assert.equal((await call("doctor")).t3_approval, "disabled");
    assert.ok(ro.every((t) => t.annotations.readOnlyHint));
    await call("send_task", request, true);
    await call("download_artifact", { ...task, artifact_id: "f" }, true);
    assert.equal(downloads, 1);
    assert.equal((await call("list_tasks")).tasks.length, 2);
    await call("local_check", { name: "git-status" }, true);
    client = await connect();
    assert.deepEqual((await call("local_checks")).checks, ["git-status"]);
    assert.match(
      (await call("local_check", { name: "git-status" }, true)).error,
      /approval unavailable/,
    );
    writeFileSync(
      join(home, "local-checks.json"),
      JSON.stringify([
        {
          name: "demo",
          command: process.execPath,
          args: [join(process.cwd(), "test/fixtures/local-server.mjs")],
          cwd: home,
          tool: "status",
          arguments: { service: "demo" },
        },
      ]),
      { mode: 0o600 },
    );
    client = await connect("sit", "fake", false, true);
    const local = { name: "demo", task_id: "t1" };
    await call("local_check", { name: "missing" }, true);
    await call("local_check", { ...local, task_id: "unknown" }, true);
    assert.equal(prompts.length, 0);
    approvals.push(false);
    await call("local_check", local, true);
    assert.equal(existsSync(join(home, "runs")), false);
    approvals.push(true, false);
    await call("local_check", local, true);
    assert.equal(readFileSync(join(home, "runs"), "utf8"), "x");
    assert.equal(sends, 2);
    assert.match(prompts.at(-1), /demo online.*redacted/s);
    approvals.push(true);
    assert.equal((await call("local_check", { name: "demo" })).shared, false);
    assert.equal(sends, 2);
    approvals.push(true, true);
    const shared = await call("local_check", local);
    assert.equal(shared.receipt.task_id, "t3");
    assert.equal(sends, 3);
    assert.equal(chats, 1);
    assert.equal((await call("list_tasks")).tasks[0].parent_task_id, "t1");
    const endpoint = {
      command: process.execPath,
      args: [join(process.cwd(), "test/fixtures/local-server.mjs")],
      cwd: home,
    };
    writeFileSync(
      join(home, "local-checks.json"),
      JSON.stringify({
        mcpServers: {
          shared: endpoint,
          private: endpoint,
          restricted: { ...endpoint, allowTools: ["status"] },
        },
        expose: ["shared", "restricted"],
      }),
    );
    assert.deepEqual((await call("local_checks")).dynamic_servers, [
      "shared",
      "restricted",
    ]);
    const dynamic = {
      name: "shared",
      tool: "echo",
      arguments: { text: "new argument" },
    };
    const count = prompts.length;
    await call("local_check", { ...dynamic, name: "private" }, true);
    await call("local_check", { ...dynamic, name: "restricted" }, true);
    assert.equal(prompts.length, count);
    approvals.push(true, true, true, true, true);
    const catalog = await call("local_check", { name: "shared" });
    assert.match(catalog.output, /inputSchema/);
    assert.match(catalog.output, /echo/);
    assert.match(catalog.output, /status/);
    assert.doesNotMatch(
      (await call("local_check", { name: "restricted" })).output,
      /echo/,
    );
    assert.equal((await call("local_check", dynamic)).output, "new argument");
    assert.match(prompts.at(-1), /new argument/);
    await call("local_check", { ...dynamic, tool: "not-advertised" }, true);
    assert.match(
      (
        await call("local_check", {
          name: "shared",
          tool: "status",
          arguments: { service: "demo" },
        })
      ).output,
      /redacted/,
    );
    assert.equal(sends, 3);
    const cloud = { task_id: "t3" };
    await call("local_check", { task_id: "t1" }, true);
    assert.equal(
      (await call("task_result", cloud)).suggested_local_check.tool,
      "echo",
    );
    approvals.push(false);
    await call("local_check", cloud, true);
    assert.equal(sends, 3);
    approvals.push(true, true);
    const result = await call("local_check", cloud);
    assert.equal(result.receipt.task_id, "t4");
    assert.equal(result.output, "from cloud");
    assert.equal(chats, 1);
    client = await connect("sit", "fake", false, true);
    approvals.push(true);
    assert.match(
      (await call("local_check", cloud, true)).error,
      /already started/,
    );
    assert.equal(sends, 4);
    const host = { task_id: "t4", server: "installed", tool: "echo" };
    const report = { task_id: "t4", output: "host response\nTOKEN=HIDDEN" };
    await call("t3_report", report, true);
    await call("t3_request", { ...host, tool: "other" }, true);
    approvals.push(false, true, false, true);
    await call("t3_request", host, true);
    assert.deepEqual((await call("t3_request", host)).arguments, {
      text: "hello",
    });
    const beforeReplay = prompts.length;
    await call("t3_request", host, true);
    assert.equal(prompts.length, beforeReplay);
    assert.match(prompts.at(-1), /agent a in chat chat/);
    await call("t3_report", report, true);
    assert.match(prompts.at(-1), /host response.*redacted/s);
    assert.doesNotMatch(prompts.at(-1), /HIDDEN/);
    assert.equal(sends, 4);
    await call("watch_tasks", { task_ids: ["t1"] });
    const followed = await call("t3_report", {
      ...report,
      watch_follow_up: true,
    });
    assert.equal(followed.task_id, "t5");
    assert.equal(followed.watch_status, "watching");
    const updates = await call("watch_events", { wait_seconds: 4 });
    assert.deepEqual(
      updates.events.map((e) => e.task_id),
      ["t1", "t5"],
    );
    await call("watch_tasks", { task_ids: [] });
    await call("t3_report", report, true);
    assert.equal(sends, 5);
    assert.equal(chats, 1);
    writeFileSync(join(home, "chat-approval"), "");
    client = await connect();
    assert.equal((await call("doctor")).t3_approval, "chat");
    assert.equal((await call("local_checks")).t3_approval_mode, "chat");
    const req = { ...host, task_id: "t5" };
    const out = { ...report, task_id: "t5" };
    const firstPrompt = await call("t3_request", req);
    assert.equal(firstPrompt.status, "awaiting_chat_approval");
    assert.equal(
      (
        await call("t3_request", {
          ...req,
          approval_id: firstPrompt.approval_id,
          decision: "deny",
        })
      ).status,
      "declined",
    );
    await call(
      "t3_request",
      { ...req, approval_id: firstPrompt.approval_id, decision: "approve" },
      true,
    );
    const second = await call("t3_request", req);
    assert.equal(
      (
        await call("t3_request", {
          ...req,
          approval_id: second.approval_id,
          decision: "approve",
        })
      ).status,
      "awaiting_host_execution",
    );
    const preview = await call("t3_report", out);
    assert.match(preview.preview, /redacted/);
    await call(
      "t3_report",
      {
        ...out,
        output: "changed",
        approval_id: preview.approval_id,
        decision: "approve",
      },
      true,
    );
    assert.equal(sends, 5);
    const next = await call("t3_report", out);
    const approved = {
      ...out,
      approval_id: next.approval_id,
      decision: "approve",
    };
    assert.equal((await call("t3_report", approved)).task_id, "t6");
    await call("t3_report", approved, true);
    assert.equal(sends, 6);
    assert.deepEqual(firstPrompt.choices, ["approve", "deny"]);
    const thread_id = "4820b062-91da-4bf8-9562-abdf15b2add4";
    const other = "b083e014-ab38-4f7e-b13e-e1f169ffe3c7";
    const run = { ...host, task_id: "t6", thread_id };
    const remember = async (name, args) => {
      const question = await call(name, args);
      assert.ok(question.choices.includes("allow_thread"));
      return call(name, {
        ...args,
        approval_id: question.approval_id,
        decision: name === "t3_request" ? "allow_15m" : "allow_thread",
      });
    };
    assert.equal(
      (await remember("t3_request", run)).status,
      "awaiting_host_execution",
    );
    assert.ok(
      (await call("t3_permissions", { thread_id })).permissions[0].expires_at,
    );
    const send = { ...report, task_id: "t6", thread_id };
    await call("t3_report", { ...send, thread_id: other }, true);
    assert.equal((await remember("t3_report", send)).task_id, "t7");
    assert.equal(
      (await call("t3_permissions", { thread_id })).permissions.length,
      2,
    );
    assert.equal(
      (await call("t3_permissions", { thread_id: other })).permissions.length,
      0,
    );
    assert.equal(
      (await call("t3_request", { ...run, task_id: "t7", thread_id: other }))
        .status,
      "awaiting_chat_approval",
    );
    assert.equal(
      (
        await call("t3_request", {
          ...run,
          task_id: "t7",
          thread_id: undefined,
        })
      ).status,
      "awaiting_chat_approval",
    );
    assert.equal(
      (await call("t3_request", { ...run, task_id: "t7" })).status,
      "awaiting_host_execution",
    );
    assert.equal(
      (await call("t3_report", { ...send, task_id: "t7" })).task_id,
      "t8",
    );
    assert.equal(
      (await call("t3_permissions", { thread_id, revoke: "share" })).permissions
        .length,
      1,
    );
    assert.deepEqual(
      (await call("t3_permissions", { thread_id, revoke: "all" })).permissions,
      [],
    );
    const pendingRun = { ...run, task_id: "t8" };
    const stale = await call("t3_request", pendingRun);
    assert.equal(stale.status, "awaiting_chat_approval");
    await call("t3_permissions", { thread_id, revoke: "execute" });
    await call(
      "t3_request",
      {
        ...pendingRun,
        approval_id: stale.approval_id,
        decision: "allow_thread",
      },
      true,
    );
    assert.deepEqual(
      (await call("t3_permissions", { thread_id })).permissions,
      [],
    );
    const freshRun = await call("t3_request", pendingRun);
    assert.notEqual(freshRun.approval_id, stale.approval_id);
    await call("t3_permissions", { thread_id: other, revoke: "all" });
    await call("t3_permissions", { thread_id, revoke: "share" });
    assert.equal(
      (
        await call("t3_request", {
          ...pendingRun,
          approval_id: freshRun.approval_id,
          decision: "deny",
        })
      ).status,
      "declined",
    );
    const beforeAll = await call("t3_request", pendingRun);
    await call("t3_permissions", { thread_id, revoke: "all" });
    await call(
      "t3_request",
      {
        ...pendingRun,
        approval_id: beforeAll.approval_id,
        decision: "approve",
      },
      true,
    );
    cwd = mkdtempSync(join(home, "repo-"));
    execFileSync("git", ["init", "-q"], { cwd });
    client = await connect();
    const shareFile = { task_id: "t1", path: "demo.txt", request_id: "file1" };
    writeFileSync(join(cwd, shareFile.path), "original");
    await call("share_file", shareFile, true);
    await call("task_workspace", { task_id: "t1", action: "bind" });
    const start = await call("share_file", shareFile);
    assert.deepEqual(start.choices, ["approve", "deny"]);
    writeFileSync(join(cwd, shareFile.path), "updated");
    await call(
      "share_file",
      { ...shareFile, approval_id: start.approval_id, decision: "approve" },
      true,
    );
    assert.equal(sends, 8);
    const fresh = await call("share_file", shareFile);
    const accepted = {
      ...shareFile,
      approval_id: fresh.approval_id,
      decision: "approve",
    };
    assert.equal((await call("share_file", accepted)).task_id, "t9");
    await call("share_file", accepted, true);
    const patch = { task_id: "t9", paths: ["demo.txt"] };
    const target = join(cwd, "demo.txt");
    writeFileSync(target, "updated\n");
    await call("review_patch", patch, true);
    await call("task_workspace", { task_id: "t9", action: "bind" });
    const proposal = await call("review_patch", patch);
    assert.match(proposal.preview, /\+reviewed/);
    assert.deepEqual(proposal.choices, ["approve", "deny"]);
    const apply = {
      ...patch,
      approval_id: proposal.approval_id,
      decision: "approve",
    };
    writeFileSync(target, "updated\nextra\n");
    await call("review_patch", apply, true);
    assert.equal(readFileSync(target, "utf8"), "updated\nextra\n");
    writeFileSync(target, "updated\n");
    const again = await call("review_patch", patch);
    const approvedPatch = { ...apply, approval_id: again.approval_id };
    assert.equal((await call("review_patch", approvedPatch)).status, "applied");
    assert.equal(readFileSync(target, "utf8"), "reviewed\n");
    await call("review_patch", approvedPatch, true);
    assert.equal(sends, 9);
    const group = {
      group_id: "parallel",
      assignments: ["a", "b"].map((agent_id) => ({
        agent_id,
        message: "authorized text",
        request_id: "group-" + agent_id,
      })),
    };
    const beforeGroup = chats;
    for (const change of [
      { agent_id: "missing" },
      { agent_id: "a" },
      { request_id: "group-a" },
      { message: "  " },
    ]) {
      await call(
        "dispatch_group",
        {
          ...group,
          assignments: [
            group.assignments[0],
            { ...group.assignments[1], ...change },
          ],
        },
        true,
      );
    }
    assert.equal(chats, beforeGroup);
    const dispatched = await call("dispatch_group", group);
    assert.deepEqual(
      dispatched.results.map((r) => r.agent_id),
      ["a", "b"],
    );
    assert.equal(
      (await call("list_tasks", { group_id: "parallel" })).tasks.length,
      2,
    );
    client = await connect();
    assert.ok(
      (await call("dispatch_group", group)).results.every((r) => r.replayed),
    );
    const progress = await call("group_status", { group_id: "parallel" });
    assert.deepEqual(progress.page_counts, { awaiting_reply: 2 });
    assert.deepEqual(progress.tasks.map((t) => t.agent_id).sort(), ["a", "b"]);
    assert.equal(progress.next_offset, null);
    const beforeDashboard = histories;
    const dashboard = await call("dashboard", { group_id: "parallel" });
    assert.deepEqual(dashboard.totals.by_status, { awaiting_reply: 2 });
    assert.equal(dashboard.totals.unchecked, 0);
    assert.equal(histories, beforeDashboard);
    const partial = await call("dispatch_group", {
      ...group,
      assignments: [
        group.assignments[0],
        { agent_id: "c", request_id: "group-c", message: "uncertain" },
      ],
    });
    assert.deepEqual(
      partial.results.map((r) => r.status),
      ["accepted", "needs_review"],
    );
    assert.equal(sends, 11);
    const sharedGroup = {
      ...group,
      shared_context: "brief\npassword=HIDDEN",
      assignments: group.assignments.map((a) => ({
        ...a,
        request_id: "sharedGroup-" + a.agent_id,
      })),
    };
    const ask = await call("dispatch_group", sharedGroup);
    assert.deepEqual(ask.choices, ["approve", "deny"]);
    assert.doesNotMatch(ask.preview, /HIDDEN/);
    assert.deepEqual(
      JSON.parse(ask.preview).map((a) => a.agent_id),
      ["a", "b"],
    );
    await call(
      "dispatch_group",
      {
        ...sharedGroup,
        shared_context: "changed",
        approval_id: ask.approval_id,
        decision: "approve",
      },
      true,
    );
    assert.equal(sends, 11);
    const retry = await call("dispatch_group", sharedGroup);
    const confirmed = {
      ...sharedGroup,
      approval_id: retry.approval_id,
      decision: "approve",
    };
    const sharedResult = await call("dispatch_group", confirmed);
    assert.ok(sharedResult.results.every((r) => r.status === "accepted"));
    await call("dispatch_group", confirmed, true);
    assert.equal(sends, 13);
    client = await connect("other");
    const blocked = await call("doctor", { check_cloud: true });
    assert.equal(blocked.cloud, "check_failed");
    assert.equal(blocked.http_status, 403);
    assert.match(blocked.hint, /workspace/);
    assert.deepEqual((await call("list_tasks")).tasks, []);
    assert.match(
      (await call("task_status", task, true)).error,
      /Unknown MCP task/,
    );
    client = await connect("sit", "different");
    assert.deepEqual((await call("list_tasks")).tasks, []);
    assert.match(
      (await call("task_status", task, true)).error,
      /Unknown MCP task/,
    );
    assert.doesNotMatch(
      readFileSync(join(home, "mcp.sqlite"), "latin1"),
      /authorized text|HIDDEN|fake|unique-key|uncertain-key/,
    );
  },
);

test("cloud can suggest a dynamic tool but cannot select its executable or destination", async () => {
  const { suggestedCheck } = await import("../dist/local.js");
  const request = {
    name: "shared",
    tool: "echo",
    arguments: { text: "hello" },
  };
  const suggest = (data) =>
    suggestedCheck("MULTICA_LOCAL_CHECK " + JSON.stringify(data));
  assert.deepEqual(suggest(request), request);
  assert.equal(suggest({ ...request, command: "other" }), undefined);
  assert.equal(suggest({ ...request, task_id: "other" }), undefined);
  assert.equal(suggestedCheck("MULTICA_LOCAL_CHECK git-status"), "git-status");
});
