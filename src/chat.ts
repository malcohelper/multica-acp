import type { DatabaseSync } from "node:sqlite";
import { preview } from "./preview.js";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { API, home, type Message } from "./api.js";
import { withoutHandoff } from "./handoff.js";
import { displayPrompt } from "./memory.js";
import { fail } from "./workspace.js";

export type Attachment = NonNullable<Message["attachments"]>[number];
function name(file: Attachment) {
  return (
    file.filename
      .replace(/[^\p{L}\p{N} ._-]/gu, "_")
      .trim()
      .replace(/^\.+/, "")
      .slice(-100)
      .replace(/^\.+/, "") || "attachment"
  );
}
export function cards(files: Attachment[] = []) {
  return files
    .map(
      (f) =>
        "📎 **" +
        name(f) +
        "**" +
        (f.size_bytes == null ? "" : " · " + f.size_bytes + " B") +
        "  \n`mc: download " +
        f.id +
        "`",
    )
    .join("\n\n");
}
export function display(m: Message, files = cards(m.attachments ?? [])) {
  const body =
    m.role === "user" ? withoutHandoff(displayPrompt(m.content)) : m.content;
  return [body, files].filter(Boolean).join("\n\n");
}

// Keep only delivery identifiers, independent of optional plaintext caching.
export function chatSync(db: DatabaseSync) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS chat_seen(session TEXT,remote TEXT,item TEXT,PRIMARY KEY(session,remote,item))",
  );
  const put = db.prepare("INSERT OR IGNORE INTO chat_seen VALUES(?,?,?)");
  const has = db.prepare(
    "SELECT 1 FROM chat_seen WHERE session=? AND remote=? AND item=?",
  );
  const initialized = db.prepare(
    "SELECT 1 FROM chat_seen WHERE session=? AND remote=? LIMIT 1",
  );
  // Cache positive IDs only. Another adapter may insert delivery IDs,
  // so a cache miss still consults SQLite. Retain only one remote at a time.
  let owner = "",
    chat = "";
  const known = new Set<string>();
  function note(session: string, remote: string, key: string) {
    if (session !== owner || remote !== chat || known.size >= 32768) {
      owner = session;
      chat = remote;
      known.clear();
    }
    if (key.length <= 256) known.add(key);
  }
  function seen(session: string, remote: string, key: string) {
    if (owner === session && chat === remote && known.has(key)) return true;
    if (!has.get(session, remote, key)) return false;
    note(session, remote, key);
    return true;
  }
  function record(session: string, remote: string, key: string) {
    if (owner === session && chat === remote && known.has(key)) return;
    put.run(session, remote, key);
    note(session, remote, key);
  }
  function mark(session: string, remote: string, m: Message) {
    if (m.content) record(session, remote, "m:" + m.id);
    for (const f of m.attachments ?? []) record(session, remote, "f:" + f.id);
  }
  return {
    mark,
    initialized: (session: string, remote: string) =>
      Boolean(initialized.get(session, remote)),
    markSent(
      session: string,
      remote: string,
      messageId: string,
      attachmentIds: string[],
    ) {
      record(session, remote, "m:" + messageId);
      for (const id of attachmentIds) record(session, remote, "f:" + id);
    },
    async pull(
      session: string,
      remote: string,
      history: Message[],
      lastTask: string,
      all: boolean,
      say: (text: string) => Promise<void>,
      show: (files: Attachment[]) => Promise<string> = async (files) =>
        cards(files),
    ) {
      // Upgrade existing threads from the last completed local task.
      const anchor =
        lastTask && !initialized.get(session, remote)
          ? history.findLastIndex(
              (m) => m.task_id === lastTask && m.role === "assistant",
            )
          : -1;
      for (const [i, m] of history.entries()) {
        if (!["user", "assistant"].includes(m.role)) continue;
        if (!all && i <= anchor) {
          mark(session, remote, m);
          continue;
        }
        const unseen = {
          ...m,
          content: !all && seen(session, remote, "m:" + m.id) ? "" : m.content,
          attachments: m.attachments?.filter(
            (f) => all || !seen(session, remote, "f:" + f.id),
          ),
        };
        if (!unseen.content && !unseen.attachments?.length) continue;
        const content = display(
          unseen,
          unseen.attachments?.length ? await show(unseen.attachments) : "",
        );
        if (!content) continue;
        await say(
          "**Multica · " +
            (m.role === "user" ? "You" : "Agent") +
            "**\n\n" +
            content +
            "\n\n",
        );
        mark(session, remote, m);
      }
    },
  };
}

const max = 20 * 1024 * 1024;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;

export function isImageFilename(filename: string): boolean {
  return IMAGE_EXT_RE.test(filename);
}

export function isValidImageBytes(data: Buffer): boolean {
  if (data.length < 12) return false;
  // PNG
  if (
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  )
    return true;
  // JPEG
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return true;
  // GIF87a / GIF89a
  if (
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38 &&
    (data[4] === 0x37 || data[4] === 0x39) &&
    data[5] === 0x61
  )
    return true;
  // WEBP (RIFF....WEBP)
  if (
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  )
    return true;
  return false;
}

export async function download(
  api: API,
  file: Attachment,
  signal: AbortSignal,
  allow?: (title: string, detail: string) => Promise<void>,
  limit = max,
  verify?: (data: Buffer) => boolean,
) {
  if ((file.size_bytes ?? 0) > limit) fail("Attachment exceeds 20 MiB");
  const label = name(file);
  if (allow) {
    await allow(
      "Download " + label,
      "Save under " +
        home +
        " and show a preview in this thread. Only open files you trust.",
    );
  }
  const meta = await api.get(
    "attachments/" + file.id,
    z.object({
      id: z.literal(file.id),
      download_url: z.string().nullish(),
      url: z.string().nullish(),
      size_bytes: z.coerce.number().int().nonnegative().nullish(),
    }),
    undefined,
    signal,
  );
  const rawUrl = meta.download_url || meta.url;
  const expected = meta.size_bytes ?? file.size_bytes;
  if (!rawUrl || (expected ?? 0) > limit)
    fail("Missing download URL or file exceeds 20 MiB");
  const url = new URL(rawUrl, api.c.server + "/");
  const local = url.origin === new URL(api.c.server).origin;
  if (url.username || url.password || (!local && url.protocol !== "https:"))
    fail("Unsupported attachment URL");
  const res = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
    headers: local
      ? {
          Authorization: "Bearer " + api.c.token,
          "X-Workspace-ID": api.c.workspace,
        }
      : undefined,
  }).catch(() => fail("Attachment download failed"));
  if (!res.ok || !res.body)
    fail("Attachment download failed (HTTP " + res.status + ")");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const bytes of res.body) {
    size += bytes.length;
    if (size > limit) fail("Attachment exceeds 20 MiB");
    chunks.push(bytes);
  }
  if (expected != null && expected !== size) fail("Incomplete attachment");
  const data = Buffer.concat(chunks);
  if (verify && !verify(data)) fail("Attachment content mismatch");
  const path = join(mkdtempSync(resolve(home, "download-")), label);
  writeFileSync(path, data, { flag: "wx", mode: 0o600 });
  return { path, data };
}

export function fileViewer(db: DatabaseSync, api: API) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS chat_downloads(session TEXT,attachment TEXT,path TEXT,digest TEXT, PRIMARY KEY(session,attachment))",
  );
  const digest = (data: Buffer) =>
    createHash("sha256").update(data).digest("hex");
  function cached(session: string, file: Attachment) {
    const row = db
      .prepare(
        "SELECT path,digest FROM chat_downloads WHERE session=? AND attachment=?",
      )
      .get(session, file.id);
    if (!row) return;
    const path = String(row.path);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > max) return;
      const data = readFileSync(path);
      if (digest(data) === row.digest) return preview(path, name(file), data);
    } catch {
      return;
    }
  }
  return {
    cached,
    replay(session: string, m: Message) {
      return display(
        m,
        (m.attachments ?? [])
          .map((f) => cached(session, f) ?? cards([f]))
          .join("\n\n"),
      );
    },
    async viewImage(
      session: string,
      file: Attachment,
      signal: AbortSignal,
      limit = 5 * 1024 * 1024,
    ) {
      if (!isImageFilename(file.filename)) return cards([file]);
      const saved = cached(session, file);
      if (saved) return saved;
      if ((file.size_bytes ?? 0) > limit) return cards([file]);
      try {
        const { path, data } = await download(
          api,
          file,
          signal,
          undefined,
          limit,
          isValidImageBytes,
        );
        db.prepare("INSERT OR REPLACE INTO chat_downloads VALUES(?,?,?,?)").run(
          session,
          file.id,
          path,
          digest(data),
        );
        return preview(path, name(file), data);
      } catch {
        signal.throwIfAborted();
        return cards([file]);
      }
    },
    async view(
      session: string,
      file: Attachment,
      signal: AbortSignal,
      allow: (title: string, detail: string) => Promise<void>,
      automatic: boolean,
    ) {
      const saved = cached(session, file);
      if (saved) return saved;
      const limit = automatic ? 5 * 1024 * 1024 : max;
      if (automatic && (file.size_bytes ?? 0) > limit) return cards([file]);
      const { path, data } = await download(api, file, signal, allow, limit);
      db.prepare("INSERT OR REPLACE INTO chat_downloads VALUES(?,?,?,?)").run(
        session,
        file.id,
        path,
        digest(data),
      );
      return preview(path, name(file), data);
    },
  };
}
