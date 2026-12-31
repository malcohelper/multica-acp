import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import {
  extractAcpBlocks,
  extractT3TextAttachments,
  validateUploadBatch,
} from "../dist/attachments.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

test("extracts and deduplicates ACP image blocks, T3 attachment lines, and blocks unsafe paths", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "multica-att-unit-"));
  const t3Dir = join(dir, ".t3", "userdata", "attachments");
  const old = process.env.MULTICA_ACP_ATTACHMENT_DIR;
  process.env.MULTICA_ACP_ATTACHMENT_DIR = t3Dir;
  t.after(() => {
    if (old === undefined) delete process.env.MULTICA_ACP_ATTACHMENT_DIR;
    else process.env.MULTICA_ACP_ATTACHMENT_DIR = old;
  });
  const cwd = join(dir, "work");
  const outside = join(dir, "secret.txt");
  mkdirSync(t3Dir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  try {
    const imgPath = join(t3Dir, "abc-image.png");
    const pdfPath = join(t3Dir, "def-spec.pdf");
    const linkPath = join(t3Dir, "sym.txt");
    writeFileSync(imgPath, TINY_PNG);
    writeFileSync(pdfPath, "%PDF-1.4\nhello pdf\n");
    writeFileSync(outside, "TOP_SECRET");
    symlinkSync(outside, linkPath);

    // 1. ACP image block + matching T3 text marker deduplicates to 1 upload with T3 filename
    const blocks = extractAcpBlocks(
      [
        {
          type: "image",
          data: TINY_PNG.toString("base64"),
          mimeType: "image/png",
        },
        {
          type: "text",
          text: [
            "Check this screenshot and PDF",
            '<t3_context version="1">',
            '<context kind="image" id="img_1">',
            "name: app-setup.png",
            "mimeType: image/png",
            "sizeBytes: 68",
            "</context>",
            '<context kind="file" id="file_1">',
            "name: spec.pdf",
            "mimeType: application/pdf",
            "sizeBytes: 19",
            "</context>",
            "</t3_context>",
            `[Attached image "app-setup.png" is saved at: ${imgPath}]`,
            `[Attached file "spec.pdf" is saved at: ${pdfPath}]`,
          ].join("\n"),
        },
      ],
      cwd,
    );
    const extracted = extractT3TextAttachments(
      blocks.rawText,
      cwd,
      blocks.uploads,
    );
    validateUploadBatch(extracted.uploads);
    assert.equal(extracted.text, "Check this screenshot and PDF");
    assert.equal(extracted.uploads.length, 2);
    assert.equal(extracted.uploads[0].filename, "app-setup.png");
    assert.equal(extracted.uploads[0].mimeType, "image/png");
    assert.equal(extracted.uploads[1].filename, "spec.pdf");
    assert.equal(extracted.uploads[1].mimeType, "application/pdf");

    // 2. Paths outside allowed roots and symlinks are NOT read
    const projectFile = join(cwd, "notes.txt");
    writeFileSync(projectFile, "private");
    for (const path of [
      outside,
      linkPath,
      projectFile,
      join(t3Dir, "missing.txt"),
      String.raw`C:\Users\daniel.t3\userdata\attachments\missing.png`,
    ]) {
      assert.throws(
        () =>
          extractT3TextAttachments(
            `[Attached file "secret.txt" is saved at: ${path}]`,
            cwd,
          ),
        /Cannot read attachment/,
      );
    }
    assert.throws(
      () =>
        extractT3TextAttachments(
          '<t3_context><context kind="file">name: missing.pdf</context></t3_context>',
          cwd,
        ),
      /Missing attachment/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "ACP uploads T3 images and documents to Multica and passes attachment_ids in Chat Mode and Issue Mode",
  { timeout: 15000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "multica-upload-e2e-"));
    const attDir = join(home, "t3-attachments");
    mkdirSync(attDir, { recursive: true });
    const imgFile = join(attDir, "shot.png");
    const docFile = join(attDir, "brief.pdf");
    writeFileSync(imgFile, TINY_PNG);
    writeFileSync(docFile, "%PDF-1.4\nMULTICA_DOC_CHECK\n");

    const uploadedPayloads = [];
    const sentMessages = [];
    const sentComments = [];

    const server = createServer(async (req, res) => {
      if (req.url?.startsWith("/ws?")) {
        res.statusCode = 404;
        return res.end();
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks);
      const reply = (x) => res.end(JSON.stringify(x));

      if (req.url === "/api/agents")
        return reply([
          { id: "a", name: "Test", runtime_availability: "online" },
        ]);
      if (req.url === "/api/upload-file") {
        const text = rawBody.toString("latin1");
        const fnMatch = text.match(/filename="([^"]+)"/);
        const ctMatch = text.match(/Content-Type:\s*([^\r\n]+)/i);
        const id = `att-${uploadedPayloads.length + 1}`;
        uploadedPayloads.push({
          id,
          filename: fnMatch?.[1] ?? "unknown",
          contentType: ctMatch?.[1]?.trim() ?? "",
          bytes: rawBody.length,
        });
        return reply({
          id,
          filename: fnMatch?.[1] ?? "unknown",
          content_type: ctMatch?.[1]?.trim() ?? "application/octet-stream",
          size_bytes: rawBody.length,
          download_url: `/api/attachments/${id}/download`,
        });
      }
      if (req.url === "/api/chat/sessions") return reply({ id: "chat-1" });
      if (req.url === "/api/chat/sessions/chat-1/pending-task")
        return reply({});
      if (req.url === "/api/chat/sessions/chat-1/messages") {
        if (req.method === "POST") {
          const parsed = JSON.parse(rawBody.toString("utf8"));
          sentMessages.push(parsed);
          return reply({
            task_id: `task-${sentMessages.length}`,
            message_id: `msg-${sentMessages.length}`,
          });
        }
        const n = sentMessages.length;
        return reply(
          n
            ? [
                {
                  id: `reply-${n}`,
                  role: "assistant",
                  content: `saw ${sentMessages[n - 1].attachment_ids?.join(",") ?? "none"}`,
                  task_id: `task-${n}`,
                },
              ]
            : [],
        );
      }
      if (req.url?.startsWith("/api/tasks/")) {
        if (req.url.endsWith("/usage")) return reply({ usage: [] });
        return reply([]);
      }
      if (req.url === "/api/issues/DOC-1" || req.url === "/api/issues/iss-1") {
        return reply({
          id: "iss-1",
          identifier: "DOC-1",
          title: "Doc test",
          assignee_type: "agent",
          assignee_id: "a",
          status_category: "todo",
          workspace_id: "workspace",
          status: "todo",
        });
      }
      if (req.url === "/api/issues/iss-1/task-runs") {
        return reply(
          sentComments.length
            ? [
                {
                  id: "run-1",
                  agent_id: "a",
                  trigger_comment_id: "cmt-1",
                  status: "completed",
                  result: "issue ok",
                },
              ]
            : [],
        );
      }
      if (req.url === "/api/issues/iss-1/comments") {
        if (req.method === "POST") {
          const parsed = JSON.parse(rawBody.toString("utf8"));
          sentComments.push(parsed);
          return reply({ id: `cmt-${sentComments.length}` });
        }
        return reply([
          {
            id: "rep-1",
            source_task_id: "run-1",
            author_id: "a",
            content: "issue ok",
          },
        ]);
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

    const p = spawn(process.execPath, ["dist/cli.js", "serve"], {
      env: {
        ...process.env,
        MULTICA_ACP_CONFIG: join(home, "none"),
        MULTICA_TOKEN: "test-only",
        MULTICA_WORKSPACE_ID: "workspace",
        MULTICA_SERVER_URL: "http://127.0.0.1:" + server.address().port,
        MULTICA_ACP_HOME: home,
        MULTICA_ACP_ATTACHMENT_DIR: attDir,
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
    assert.equal(init.result.agentCapabilities.promptCapabilities.image, true);

    const { sessionId } = (
      await call("session/new", { cwd: home, mcpServers: [] })
    ).result;

    // 1. Declining upload permission prevents upload
    const denied = await call(
      "session/prompt",
      {
        sessionId,
        prompt: [
          {
            type: "text",
            text: `Check doc\n[Attached file "brief.pdf" is saved at: ${docFile}]`,
          },
        ],
      },
      false,
    );
    assert.ok(denied.error);
    assert.equal(uploadedPayloads.length, 0);

    // 2. Approving uploads BOTH image (ACP block + T3 path deduped) and PDF document
    const chatTurn = await call(
      "session/prompt",
      {
        sessionId,
        prompt: [
          {
            type: "image",
            data: TINY_PNG.toString("base64"),
            mimeType: "image/png",
          },
          {
            type: "text",
            text: [
              "Please inspect both files",
              `[Attached image "shot.png" is saved at: ${imgFile}]`,
              `[Attached file "brief.pdf" is saved at: ${docFile}]`,
            ].join("\n"),
          },
        ],
      },
      true,
    );
    assert.equal(chatTurn.error, undefined);
    assert.equal(uploadedPayloads.length, 2);
    assert.deepEqual(
      uploadedPayloads.map((u) => u.filename),
      ["shot.png", "brief.pdf"],
    );
    assert.deepEqual(sentMessages[0].attachment_ids, ["att-1", "att-2"]);
    assert.equal(sentMessages[0].content, "Please inspect both files");
    assert.match(chatTurn.texts.join(""), /saw att-1,att-2/);

    // 3. Issue Mode also uploads attachments and binds attachment_ids to the comment
    await call(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: "/mc:issue DOC-1" }] },
      true,
    );
    const issueTurn = await call(
      "session/prompt",
      {
        sessionId,
        prompt: [
          {
            type: "text",
            text: `Attached PDF\n[Attached file "brief.pdf" is saved at: ${docFile}]`,
          },
        ],
      },
      true,
    );
    assert.equal(issueTurn.error, undefined);
    assert.equal(sentComments.length, 1);
    assert.deepEqual(sentComments[0].attachment_ids, ["att-3"]);
    assert.doesNotMatch(sentComments[0].content, /is saved at:/);
  },
);
