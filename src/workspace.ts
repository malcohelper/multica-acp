import {
  lstatSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  chmodSync,
} from "node:fs";
import { join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { applyPatch, parsePatch, createPatch } from "diff";
import { RequestError } from "@agentclientprotocol/sdk";

export const MAX_FILES = 8;
export const MAX_FILE_BYTES = 65536;
export const MAX_TOTAL_BYTES = 196608;
export const MAX_PATCH_BYTES = 262144;

export function fail(msg: string): never {
  throw new RequestError(-32000, msg);
}

export function parsePaths(input: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i++;
    if (i >= input.length) break;
    let value = "";
    const ch = input[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < input.length && input[i] !== quote) {
        if (quote === '"' && input[i] === "\\" && i + 1 < input.length) i++;
        value += input[i++];
      }
      if (i >= input.length || input[i] !== quote)
        fail("Unclosed quote in path");
      i++;
    } else {
      while (i < input.length && !/\s/.test(input[i])) value += input[i++];
    }
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

export function snapshot(cwd: string, name: string) {
  if (!isAbsolute(cwd) || !name || name.includes("\\") || isAbsolute(name))
    fail("Use a relative file path");
  let path = realpathSync(cwd);
  for (const part of name.split("/")) {
    if (
      !/^[\w-][\w. -]*$/.test(part) ||
      /^(node_modules|credentials|secrets?|id_rsa|id_ed25519)(\.|$)|\.(pem|key|p12|pfx)$/i.test(
        part,
      )
    )
      fail("Blocked path");
    path = join(path, part);
    if (lstatSync(path).isSymbolicLink()) fail("Symlinks are blocked");
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES)
    fail("Select a regular text file up to 64 KiB");
  const body = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
    readFileSync(path),
  );
  if (body.includes("\0")) fail("Binary file");
  return {
    cwd,
    name,
    path,
    body,
    bytes: stat.size,
    mode: stat.mode & 0o777,
  };
}
export type Snapshot = ReturnType<typeof snapshot>;

export function snapshots(cwd: string, names: string[]): Snapshot[] {
  const unique = [...new Set(names)];
  if (!unique.length) fail("Specify at least one file path");
  if (unique.length > MAX_FILES)
    fail(`Share at most ${MAX_FILES} files at once`);
  const list = unique.map((name) => snapshot(cwd, name));
  const total = list.reduce((sum, f) => sum + f.bytes, 0);
  if (total > MAX_TOTAL_BYTES)
    fail(
      `Combined file size exceeds ${Math.round(MAX_TOTAL_BYTES / 1024)} KiB`,
    );
  return list;
}

export interface FilePatch {
  file: Snapshot;
  next: string;
  diff: string;
}
export interface PatchSet {
  edits: FilePatch[];
  diff: string;
}

export function preview(file: Snapshot, reply: string): FilePatch {
  const set = previewMany([file], reply);
  if (set.edits.length !== 1) fail("Expected one fenced diff");
  return set.edits[0];
}

export function previewMany(files: Snapshot[], reply: string): PatchSet {
  const blocks = [
    ...reply.matchAll(/^```(?:diff|patch)\s*\n([\s\S]*?)^```/gm),
  ].map((m) => m[1]);
  if (!blocks.length) fail("Expected at least one fenced diff");
  const combined = blocks.join("\n");
  if (combined.length > MAX_PATCH_BYTES) fail("Diff exceeds size limit");
  const patches = parsePatch(combined).filter((p) => p.hunks.length > 0);
  if (!patches.length) fail("No hunks found in diff");
  const byName = new Map(files.map((f) => [f.name, f]));
  const seen = new Set<string>();
  const edits: FilePatch[] = [];
  for (const p of patches) {
    const oldName = (p.oldFileName ?? "").replace(/^a\//, "");
    const newName = (p.newFileName ?? "").replace(/^b\//, "");
    if (!oldName || oldName !== newName)
      fail("Patch must modify only shared files (no rename, create or delete)");
    const file = byName.get(oldName);
    if (!file) fail("Patch targets a file that was not shared: " + oldName);
    if (seen.has(oldName)) fail("Duplicate patch for file: " + oldName);
    seen.add(oldName);
    const next = applyPatch(file.body, p);
    if (
      next === false ||
      next === file.body ||
      next.includes("\0") ||
      Buffer.byteLength(next) > MAX_FILE_BYTES
    )
      fail("Patch does not apply cleanly to " + oldName);
    edits.push({ file, next, diff: createPatch(file.name, file.body, next) });
  }
  return { edits, diff: edits.map((e) => e.diff).join("\n") };
}

export function commitPatch(edit: FilePatch) {
  commitPatches({ edits: [edit], diff: edit.diff });
}

export function commitPatches({ edits }: PatchSet) {
  if (!edits.length) fail("No edits to apply");
  // Verify every target before touching disk so a stale file aborts cleanly.
  for (const { file } of edits) {
    const current = snapshot(file.cwd, file.name);
    if (
      current.path !== file.path ||
      current.body !== file.body ||
      current.mode !== file.mode
    )
      fail("File changed (" + file.name + "). Share again.");
  }
  const staged = edits.map((edit) => {
    const tmp = edit.file.path + "." + randomUUID();
    writeFileSync(tmp, edit.next, { flag: "wx", mode: 0o600 });
    chmodSync(tmp, edit.file.mode);
    return { edit, tmp };
  });
  const committed: FilePatch[] = [];
  try {
    for (const { edit, tmp } of staged) {
      renameSync(tmp, edit.file.path);
      committed.push(edit);
    }
  } catch (e) {
    for (const { tmp } of staged) {
      try {
        unlinkSync(tmp);
      } catch {
        // already renamed or removed
      }
    }
    for (const edit of committed.reverse()) {
      try {
        const restore = edit.file.path + "." + randomUUID();
        writeFileSync(restore, edit.file.body, { flag: "wx", mode: 0o600 });
        chmodSync(restore, edit.file.mode);
        renameSync(restore, edit.file.path);
      } catch {
        // best-effort rollback
      }
    }
    throw e;
  }
}
