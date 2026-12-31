import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import type * as acp from "@agentclientprotocol/sdk";
import { RequestError } from "@agentclientprotocol/sdk";

export const MAX_UPLOAD_FILES = 8;
export const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_TOTAL_BYTES = 50 * 1024 * 1024;

export type PendingUpload = {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  sha256: string;
  source: "acp-image" | "acp-resource" | "acp-link" | "t3-attachment";
};

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".html": "text/html",
  ".htm": "text/html",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip",
};

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/json": ".json",
};

const SECRET_FILE_RE =
  /(?:^|[/\\])(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.pem|.*\.key|.*\.p12|.*\.pfx|credentials\.json|secrets?\.(?:json|ya?ml|toml))$/i;

function safeFilename(raw: string, fallbackExt = ""): string {
  const clean = basename(raw.replace(/\\/g, "/"))
    .replace(/[\r\n\0]/g, "")
    .trim();
  if (clean && clean !== "." && clean !== "..") return clean;
  return `attachment${fallbackExt || ".bin"}`;
}

function guessMime(filename: string, provided?: string | null): string {
  const trimmed = provided?.trim();
  if (trimmed) return trimmed;
  const ext = extname(filename).toLowerCase();
  return EXT_TO_MIME[ext] ?? "application/octet-stream";
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveSafeDir(dir: string | undefined): string | null {
  if (!dir) return null;
  try {
    return realpathSync(resolve(dir));
  } catch {
    return resolve(dir);
  }
}

function readLocalAttachment(
  filePath: string,
  cwd?: string,
): Uint8Array | null {
  const resolved = resolve(filePath);
  let stat;
  try {
    stat = lstatSync(resolved);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  let real: string;
  try {
    real = realpathSync(resolved);
  } catch {
    return null;
  }
  const overrideRoot = resolveSafeDir(process.env.MULTICA_ACP_ATTACHMENT_DIR);
  const t3DefaultRoot = resolveSafeDir(
    join(homedir(), ".t3", "userdata", "attachments"),
  );
  const cwdRoot = resolveSafeDir(cwd);

  const inT3Attachments =
    Boolean(overrideRoot && isWithin(overrideRoot, real)) ||
    Boolean(t3DefaultRoot && isWithin(t3DefaultRoot, real));
  const inCwd = Boolean(cwdRoot && isWithin(cwdRoot, real));

  if (!inT3Attachments && !inCwd) return null;
  if (inCwd && !inT3Attachments && cwdRoot) {
    const rel = relative(cwdRoot, real);
    if (
      rel.split(/[/\\]/).some((seg) => seg.startsWith(".")) ||
      SECRET_FILE_RE.test(real)
    ) {
      return null;
    }
  }
  if (stat.size > MAX_UPLOAD_FILE_BYTES) {
    throw new RequestError(
      -32000,
      `Attachment ${safeFilename(filePath)} exceeds the 25 MiB upload limit.`,
    );
  }
  return new Uint8Array(readFileSync(real));
}

function pushUpload(
  list: PendingUpload[],
  filename: string,
  mimeType: string,
  bytes: Uint8Array,
  source: PendingUpload["source"],
) {
  if (bytes.byteLength > MAX_UPLOAD_FILE_BYTES) {
    throw new RequestError(
      -32000,
      `Attachment ${filename} exceeds the 25 MiB upload limit.`,
    );
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const existing = list.find((u) => u.sha256 === sha256);
  if (existing) {
    if (existing.source === "acp-image" && source !== "acp-image") {
      existing.filename = filename;
      existing.mimeType = mimeType;
    }
    return;
  }
  list.push({ filename, mimeType, bytes, sha256, source });
  validateUploadBatch(list);
}

type T3ContextMeta = {
  kind: "image" | "file";
  name: string;
  mimeType?: string;
};

const T3_CONTEXT_BLOCK_RE = /<t3_context\b[^>]*>([\s\S]*?)<\/t3_context>/g;
const T3_CONTEXT_ENTRY_RE = /<context\b([^>]*)>([\s\S]*?)<\/context>/g;
const T3_ATTACHED_LINE_RE =
  /^[ \t]*\[Attached (image|file) "([^"\r\n]+)" is saved at: ([^\r\n\]]+)\][ \t]*$/gm;

function parseT3ContextBlock(inner: string): T3ContextMeta[] | null {
  const entries: T3ContextMeta[] = [];
  for (const m of inner.matchAll(T3_CONTEXT_ENTRY_RE)) {
    const attrs = m[1];
    const kindMatch = attrs.match(/\bkind="(image|file)"/);
    if (!kindMatch) return null;
    const body = m[2];
    const nameMatch = body.match(/^\s*name:\s*(.+?)\s*$/m);
    if (!nameMatch) return null;
    const mimeMatch = body.match(/^\s*mimeType:\s*(.+?)\s*$/m);
    entries.push({
      kind: kindMatch[1] as "image" | "file",
      name: safeFilename(nameMatch[1]),
      mimeType: mimeMatch?.[1]?.trim(),
    });
  }
  return entries.length ? entries : null;
}

export function extractAcpBlocks(
  prompt: readonly acp.ContentBlock[],
  cwd: string,
): {
  rawText: string;
  uploads: PendingUpload[];
  hasEmbeddedTextResource: boolean;
} {
  const textParts: string[] = [];
  const uploads: PendingUpload[] = [];
  let hasEmbeddedTextResource = false;

  for (const block of prompt) {
    if (block.type === "text") {
      textParts.push(block.text);
      continue;
    }
    if (block.type === "image") {
      const bytes = new Uint8Array(Buffer.from(block.data, "base64"));
      const mimeType = block.mimeType || "image/png";
      const ext = MIME_TO_EXT[mimeType.toLowerCase()] ?? ".png";
      const name = block.uri ? safeFilename(block.uri, ext) : `image${ext}`;
      pushUpload(uploads, name, mimeType, bytes, "acp-image");
      continue;
    }
    if (block.type === "resource") {
      if ("text" in block.resource) {
        hasEmbeddedTextResource = true;
        textParts.push(block.resource.text);
        continue;
      }
      if ("blob" in block.resource) {
        const bytes = new Uint8Array(
          Buffer.from(block.resource.blob, "base64"),
        );
        const ext =
          MIME_TO_EXT[(block.resource.mimeType ?? "").toLowerCase()] ?? ".bin";
        const filename = safeFilename(block.resource.uri, ext);
        const mimeType = guessMime(filename, block.resource.mimeType);
        pushUpload(uploads, filename, mimeType, bytes, "acp-resource");
        continue;
      }
    }
    if (block.type === "resource_link") {
      if (block.uri.startsWith("file://")) {
        let localPath: string;
        try {
          localPath = fileURLToPath(block.uri);
        } catch {
          throw new RequestError(-32000, "Invalid file resource_link URI");
        }
        const bytes = readLocalAttachment(localPath, cwd);
        if (!bytes)
          throw new RequestError(
            -32000,
            "Cannot read local attachment. Reattach the file in T3.",
          );
        {
          const filename = safeFilename(block.name || localPath);
          const mimeType = guessMime(filename, block.mimeType);
          pushUpload(uploads, filename, mimeType, bytes, "acp-link");
          continue;
        }
      }
      textParts.push(`[${block.name}](${block.uri})`);
      continue;
    }
    throw new RequestError(
      -32000,
      `Unsupported prompt content type: ${block.type}`,
    );
  }

  return {
    rawText: textParts.join("\n"),
    uploads,
    hasEmbeddedTextResource,
  };
}

export function extractT3TextAttachments(
  text: string,
  cwd: string,
  existing: readonly PendingUpload[] = [],
): {
  text: string;
  uploads: PendingUpload[];
} {
  const uploads: PendingUpload[] = existing.map((u) => ({ ...u }));
  const contextMeta: T3ContextMeta[] = [];

  let cleaned = text.replace(T3_CONTEXT_BLOCK_RE, (full, inner: string) => {
    const parsed = parseT3ContextBlock(inner);
    if (!parsed) return full;
    contextMeta.push(...parsed);
    return "";
  });

  cleaned = cleaned.replace(
    T3_ATTACHED_LINE_RE,
    (full, kind: string, rawName: string, rawPath: string) => {
      const filename = safeFilename(rawName);
      // Text markers may be quoted or forged. Never use them to read project files.
      const bytes = isAbsolute(rawPath.trim())
        ? readLocalAttachment(rawPath.trim())
        : null;
      if (!bytes)
        throw new RequestError(
          -32000,
          "Cannot read attachment " + filename + ". Reattach the file in T3.",
        );
      const meta = contextMeta.find(
        (m) => m.name === filename && m.kind === kind,
      );
      const mimeType = guessMime(filename, meta?.mimeType);
      pushUpload(uploads, filename, mimeType, bytes, "t3-attachment");
      return "";
    },
  );

  if (contextMeta.length) {
    let imgIdx = 0;
    const imageMetas = contextMeta.filter((m) => m.kind === "image");
    for (const u of uploads) {
      if (u.source === "acp-image" && imageMetas[imgIdx]) {
        u.filename = imageMetas[imgIdx].name;
        if (imageMetas[imgIdx].mimeType)
          u.mimeType = imageMetas[imgIdx].mimeType!;
        imgIdx++;
      }
    }
  }

  if (contextMeta.some((m) => !uploads.some((u) => u.filename === m.name))) {
    throw new RequestError(
      -32000,
      "Missing attachment data. Reattach the file in T3.",
    );
  }
  return {
    text: cleaned === text ? text : cleaned.trim(),
    uploads,
  };
}

export function validateUploadBatch(uploads: readonly PendingUpload[]): void {
  if (uploads.length > MAX_UPLOAD_FILES) {
    throw new RequestError(
      -32000,
      `Too many attachments (${uploads.length}). Maximum is ${MAX_UPLOAD_FILES} per message.`,
    );
  }
  const totalBytes = uploads.reduce((sum, u) => sum + u.bytes.byteLength, 0);
  if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
    throw new RequestError(
      -32000,
      "Attachments exceed the 50 MiB total upload limit per message.",
    );
  }
}

export function formatUploadSummary(uploads: readonly PendingUpload[]): string {
  return uploads
    .map((u) => `${u.filename} (${u.mimeType}, ${u.bytes.byteLength} B)`)
    .join("\n");
}
