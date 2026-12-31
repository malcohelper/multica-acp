import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test(
  "stdio MCP discovers nine tools, dispatches once and resumes with scoped state",
  { timeout: 20000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "mc-mcp-"));
    let chats = 0,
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
            res.statusCode = 503;
            return reply({ message: "HIDDEN" });
          }
          sends++;
          assert.equal(JSON.parse(body).content, "authorized text");
          return reply({ task_id: "t" + sends, message_id: "m" + sends });
        }
        return reply([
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
      if (url === "/api/chat/sessions/chat/pending-task")
        return reply(
          done
            ? {}
            : {
                task_id: "other",
                status: "running",
                queued_tasks: [{ task_id: "t1" }],
              },
        );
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
    t.after(async () => {
      for (const c of clients) await c.close();
      server.closeAllConnections();
      server.close();
      rmSync(home, { recursive: true, force: true });
    });
    async function connect(workspace = "sit", token = "fake") {
      const client = new Client({ name: "mcp-smoke", version: "1.0.0" });
      clients.push(client);
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["dist/cli.js", "mcp", "--workspace", workspace],
          env: {
            MULTICA_SERVER_URL: "http://127.0.0.1:" + server.address().port,
            MULTICA_TOKEN: token,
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
    assert.equal(tools.length, 9);
    assert.equal(
      tools.filter((tool) => !tool.annotations.readOnlyHint).length,
      2,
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
    assert.equal((await call("list_agents")).agents.length, 3);
    await call("send_task", { agent: "Other", message: "no" }, true);
    await call("send_task", { agent: "missing", message: "no" }, true);
    assert.equal(chats, 0);
    const sent = await call("send_task", {
      agent: "Demo",
      message: "authorized text",
    });
    assert.equal(sent.task_id, "t1");
    const task = { task_id: sent.task_id };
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
    assert.equal((await call("resume_task", task)).status, "completed");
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
    assert.equal(
      (await call("task_result", { task_id: "t2" })).status,
      "failed",
    );
    assert.match(
      (
        await call(
          "send_task",
          { agent: "a", message: "uncertain", follow_up_task_id: "t1" },
          true,
        )
      ).error,
      /Delivery uncertain/,
    );
    await call("get_issue", { issue: "../bad" }, true);
    await call("task_events", { ...task, limit: 51 }, true);
    await call("resume_task", { ...task, wait_seconds: 21 }, true);
    client = await connect("other");
    assert.match(
      (await call("task_status", task, true)).error,
      /Unknown MCP task/,
    );
    client = await connect("sit", "different");
    assert.match(
      (await call("task_status", task, true)).error,
      /Unknown MCP task/,
    );
    assert.doesNotMatch(
      readFileSync(join(home, "mcp.sqlite"), "latin1"),
      /authorized text|HIDDEN|fake/,
    );
  },
);
