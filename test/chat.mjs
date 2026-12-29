import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { chatSync, download } from "../dist/chat.js";

test("resume catches web messages and late attachments once across restarts", async () => {
  const db = new DatabaseSync(":memory:");
  const out = [];
  const pull = (history) =>
    chatSync(db).pull("local", "remote", history, "task", false, async (text) =>
      out.push(text),
    );
  const history = [
    { id: "prior", role: "assistant", content: "prior reply", task_id: "task" },
    { id: "web", role: "user", content: "new question" },
  ];
  await pull(history);
  assert.equal(out.length, 1);
  assert.match(out[0], /new question/);
  history[1].attachments = [
    { id: "late", filename: "file.txt", size_bytes: 0 },
  ];
  await pull(history);
  await pull(history);
  assert.equal(out.length, 2);
  assert.match(out[1], /file.txt/);
  assert.doesNotMatch(out[1], /new question/);
  assert.doesNotMatch(
    JSON.stringify(db.prepare("select * from chat_seen").all()),
    /new question|file.txt/,
  );
  db.close();
});

test("oversized files and non-HTTPS external downloads are rejected", async () => {
  const file = { id: "file", filename: "file.txt" };
  const api = {
    c: { server: "https://example.org" },
    get: async () => ({ download_url: "http://example.net/data" }),
  };
  const signal = AbortSignal.timeout(1000);
  await assert.rejects(
    download(api, { ...file, size_bytes: 21 * 1024 * 1024 }, signal, async () =>
      assert.fail(),
    ),
    /20 MiB/,
  );
  await assert.rejects(
    download(api, file, signal, async () => {}),
    /Unsupported attachment URL/,
  );
});

import { preview } from "../dist/preview.js";
test("T3 preview includes an openable file and bounded document text", () => {
  const md = preview(
    "/tmp/test path/a.md",
    "a.md",
    Buffer.from(
      "# Hello **world**\n\n![remote](https://example.org/track)\n\n" +
        "a".repeat(2400),
    ),
  );
  assert.match(md, /\/tmp\/test%20path\/a\.md/);
  assert.match(md, /Hello world/);
  assert.doesNotMatch(md, /example.org|\*\*|# Hello/);
  assert.ok(md.length < 1900);
  const png = preview(
    "/tmp/picture.png",
    "picture.png",
    Buffer.from([137, 80, 78, 71]),
  );
  assert.ok(png.includes("![picture.png](/tmp/picture.png)"));
  const binary = preview(
    "/tmp/doc.pdf",
    "doc.pdf",
    Buffer.from("private binary"),
  );
  assert.ok(binary.includes("/tmp/doc.pdf"));
  assert.doesNotMatch(binary, /private binary/);
});
