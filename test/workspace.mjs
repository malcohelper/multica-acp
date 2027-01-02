import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  snapshot,
  snapshots,
  parsePaths,
  preview,
  previewMany,
  commitPatch,
  commitPatches,
  MAX_FILES,
} from "../dist/workspace.js";

test("rejects escapes, hidden files, symlinks, mismatched targets and stale patches", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mc-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "file");
  writeFileSync(path, "a\n");
  symlinkSync(path, join(dir, "link"));
  for (const bad of ["../file", ".env", "link", path, "secret.key"])
    assert.throws(() => snapshot(dir, bad));
  const f = snapshot(dir, "file");
  const reply = "```diff\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-a\n+b\n```";
  assert.throws(() => preview(f, reply.replace("b/file", "b/other")));
  const patch = preview(f, reply);
  writeFileSync(path, "user changes");
  assert.throws(() => commitPatch(patch), /changed/);
  assert.equal(readFileSync(path, "utf8"), "user changes");
});

test("parsePaths handles quotes, spaces, deduplication and unclosed quotes", () => {
  assert.deepEqual(parsePaths(`a.ts "dir/my file.ts" 'b c.ts' a.ts`), [
    "a.ts",
    "dir/my file.ts",
    "b c.ts",
  ]);
  assert.throws(() => parsePaths(`"unclosed.ts`), /Unclosed/);
});

test("multi-file snapshots enforce limits and commitPatches aborts atomically on stale file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mc-multi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const names = [];
  for (let i = 0; i < MAX_FILES + 1; i++) {
    const name = `f${i}.txt`;
    writeFileSync(join(dir, name), `line-${i}\n`);
    names.push(name);
  }
  assert.throws(() => snapshots(dir, names), /at most/);

  const bigA = join(dir, "bigA.txt");
  const bigB = join(dir, "bigB.txt");
  const bigC = join(dir, "bigC.txt");
  const bigD = join(dir, "bigD.txt");
  for (const p of [bigA, bigB, bigC, bigD]) writeFileSync(p, "x".repeat(55000));
  assert.throws(
    () => snapshots(dir, ["bigA.txt", "bigB.txt", "bigC.txt", "bigD.txt"]),
    /Combined/,
  );

  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "b.ts"), "export const b = 2;\n");
  const shared = snapshots(dir, ["a.ts", "b.ts"]);
  const reply = [
    "```diff",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1 +1 @@",
    "-export const a = 1;",
    "+export const a = 10;",
    "```",
    "```diff",
    "--- a/b.ts",
    "+++ b/b.ts",
    "@@ -1 +1 @@",
    "-export const b = 2;",
    "+export const b = 20;",
    "```",
  ].join("\n");
  assert.throws(
    () => previewMany(shared, reply.replaceAll("b.ts", "unshared.ts")),
    /not shared/,
  );
  assert.throws(
    () =>
      previewMany(
        shared,
        reply +
          "\n```diff\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = 3;\n```",
      ),
    /Duplicate/,
  );
  const patchSet = previewMany(shared, reply);
  assert.equal(patchSet.edits.length, 2);

  // Modify b.ts after preview — atomic pre-check must leave a.ts untouched too.
  writeFileSync(join(dir, "b.ts"), "export const b = 99;\n");
  assert.throws(() => commitPatches(patchSet), /b\.ts/);
  assert.equal(
    readFileSync(join(dir, "a.ts"), "utf8"),
    "export const a = 1;\n",
  );
  assert.equal(
    readFileSync(join(dir, "b.ts"), "utf8"),
    "export const b = 99;\n",
  );

  // Re-snapshot and commit cleanly.
  const fresh = snapshots(dir, ["a.ts", "b.ts"]);
  const freshSet = previewMany(
    fresh,
    reply.replace("-export const b = 2;", "-export const b = 99;"),
  );
  commitPatches(freshSet);
  assert.equal(
    readFileSync(join(dir, "a.ts"), "utf8"),
    "export const a = 10;\n",
  );
  assert.equal(
    readFileSync(join(dir, "b.ts"), "utf8"),
    "export const b = 20;\n",
  );
});

test("failed staging cleans earlier temporary files and preserves originals", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "patch-cleanup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const names = ["a.txt", "b.txt"];
  for (const name of names) writeFileSync(join(dir, name), "original");
  const edits = snapshots(dir, names).map((file) => ({
    file,
    next: "updated",
    diff: "",
  }));
  // Inject an error after the second temp file is opened, before either rename.
  edits[1].next = null;
  assert.throws(() => commitPatches({ edits, diff: "" }), {
    code: "ERR_INVALID_ARG_TYPE",
  });
  assert.deepEqual(readdirSync(dir).sort(), names);
  for (const name of names)
    assert.equal(readFileSync(join(dir, name), "utf8"), "original");
});
