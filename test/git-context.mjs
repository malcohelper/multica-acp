import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { gitContext } from "../dist/git-context.js";
test("workspace reports nested, unborn and detached Git state without paths", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "workspace-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const nested = join(cwd, "nested");
  mkdirSync(nested);
  const read = () => gitContext(nested, new AbortController().signal);
  assert.equal((await read()).git, false);
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q", "-b", "main");
  assert.deepEqual(await read(), {
    git: true,
    repository: basename(cwd),
    branch: "main",
    commit: null,
    detached: false,
  });
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.org",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-qm",
    "test",
  );
  git("checkout", "-q", "--detach");
  assert.deepEqual(await read(), {
    git: true,
    repository: basename(cwd),
    branch: null,
    commit: git("rev-parse", "HEAD").toString().trim(),
    detached: true,
  });
  await assert.rejects(gitContext(cwd, AbortSignal.abort()), {
    name: "AbortError",
  });
});
