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

export function fail(msg: string): never {
  throw new RequestError(-32000, msg);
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
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536)
    fail("Select a regular text file up to 64 KiB");
  const body = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
    readFileSync(path),
  );
  if (body.includes("\0")) fail("Binary file");
  return { cwd, name, path, body, mode: stat.mode & 0o777 };
}
export type Snapshot = ReturnType<typeof snapshot>;
export function preview(file: Snapshot, reply: string) {
  const block = reply.match(/^```(?:diff|patch)\s*\n([\s\S]*?)^```/m);
  if (!block || block[1].length > 131072) fail("Expected one fenced diff");
  const patches = parsePatch(block[1]);
  const p = patches[0];
  if (
    patches.length !== 1 ||
    !p.hunks.length ||
    ![file.name, "a/" + file.name].includes(p.oldFileName ?? "") ||
    ![file.name, "b/" + file.name].includes(p.newFileName ?? "")
  )
    fail("Patch must modify only the shared file");
  const next = applyPatch(file.body, p);
  if (
    next === false ||
    next === file.body ||
    next.includes("\0") ||
    Buffer.byteLength(next) > 65536
  )
    fail("Patch does not apply cleanly");
  return { file, next, diff: createPatch(file.name, file.body, next) };
}
export function commitPatch({ file, next }: ReturnType<typeof preview>) {
  const current = snapshot(file.cwd, file.name);
  if (
    current.path !== file.path ||
    current.body !== file.body ||
    current.mode !== file.mode
  )
    fail("File changed. Share again.");
  const tmp = file.path + "." + randomUUID();
  writeFileSync(tmp, next, { flag: "wx", mode: 0o600 });
  try {
    chmodSync(tmp, file.mode);
    renameSync(tmp, file.path);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
}
