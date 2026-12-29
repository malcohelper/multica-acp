import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot, preview, commitPatch } from "../dist/workspace.js";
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
