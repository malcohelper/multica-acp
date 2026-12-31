import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  chatSync,
  download,
  isImageFilename,
  isValidImageBytes,
} from "../dist/chat.js";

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

test("image filename and magic-byte validators accept raster images and reject scripts/garbage", () => {
  assert.equal(isImageFilename("tc02-revisit-bars.png"), true);
  assert.equal(isImageFilename("shot.JPG"), true);
  assert.equal(isImageFilename("demo.webp"), true);
  assert.equal(isImageFilename("anim.gif"), true);
  assert.equal(isImageFilename("vector.svg"), false);
  assert.equal(isImageFilename("report.md"), false);

  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ]);
  const jpg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  ]);
  const gif = Buffer.from("GIF89a000000");
  const webp = Buffer.from("RIFF0000WEBP");
  assert.equal(isValidImageBytes(png), true);
  assert.equal(isValidImageBytes(jpg), true);
  assert.equal(isValidImageBytes(gif), true);
  assert.equal(isValidImageBytes(webp), true);
  assert.equal(isValidImageBytes(Buffer.from("<svg><script/></svg>")), false);
  assert.equal(isValidImageBytes(Buffer.from("not an image at all")), false);
  assert.equal(isValidImageBytes(Buffer.from([0x89, 0x50])), false);
});

test("seen ID cache keeps late files, full replays and independent remotes intact", async () => {
  const db = new DatabaseSync(":memory:");
  const sync = chatSync(db);
  const rows = [{ id: "m", role: "assistant", content: "body" }];
  const out = [];
  const pull = (remote, all = false) =>
    sync.pull("s", remote, rows, "", all, (text) => out.push(text));
  await pull("first");
  await pull("first");
  rows[0].attachments = [{ id: "f", filename: "later.txt" }];
  await pull("first");
  assert.equal(out.length, 2);
  assert.doesNotMatch(out[1], /body/);
  assert.match(out[1], /later.txt/);
  await pull("second");
  await pull("first");
  assert.equal(out.length, 3);
  await pull("first", true);
  assert.match(out[3], /body[\s\S]*later.txt/);
  db.close();
});
