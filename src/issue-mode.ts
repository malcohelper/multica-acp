import { cursorBatch, PrefixCache } from "./checkpoints.js";
import { callId, TaskTools } from "./task-events.js";
import {metrics} from "./markdown.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import type * as acp from "@agentclientprotocol/sdk";
import { z } from "zod";
import {
  API,
  issue,
  report,
  MulticaError,
  chunks,
  resumeChunks,
  type TaskChunk,
} from "./api.js";
import { fail } from "./workspace.js";
import { cards, isImageFilename, type Attachment } from "./chat.js";
import type { RealtimeClient } from "./realtime.js";
import {
  formatStaleVersionNotice,
  inspectAdapterVersion,
} from "./version.js";

const id = z.string().regex(/^[\w-]+$/);
const run = z.object({
  id,
  agent_id: id.nullish(),
  status: z.string(),
  can_supplement: z.boolean().nullish(),
  trigger_comment_id: id.nullish(),
  delivered_comment_ids: z.array(id).nullish(),
  result: z.unknown().optional(),
});
const comment = z.object({
  id,
  content: z.string(),
  source_task_id: id.nullish(),
  author_id: id.nullish(),
  attachments: z
    .array(
      z.object({
        id,
        filename: z.string(),
        size_bytes: z.coerce.number().nullish(),
      }),
    )
    .nullish(),
});
const terminal = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "timed_out",
  "succeeded",
]);
// Multica paths contain task-<id>, which otherwise matches the sk- token prefix.
const SECRET_RE =
  /(password|passwd|token|secret|(?:api|admin|access)[_-]?key|authorization|cookie|gh[pousr]_|github_pat_|npm_|mul_|bearer\s+\S+|glpat-\S+|(?<!ta)sk-[A-Za-z0-9_-]{12,}|database[_-]?url|private[_-]?key|:\/\/[^/\s]+@|(?:^|\s)(?:-p\s+\S+|Basic\s+[\w+/=]+)|AKIA[A-Z0-9]{16}|xox[baprs]-|eyJ[\w-]+\.[\w-]+\.[\w-]+)/i;

const PEM_BLOCK_RE =
  /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi;

const MAX_TOOL_TEXT_CHARS = 32_000;
const REMOTE_IMAGE_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|bmp|ico|svg|avif|tiff?)$/i;
const MAX_AUTO_IMAGES = 8;

type Binding = {
  issue: string;
  label: string;
  request: string | null;
  digest: string | null;
  comment: string | null;
  task: string | null;
  seq: number;
};
type Turn = {
  session: string;
  content: string;
  plain: boolean;
  uploadDigest?: string;
  uploadAttachments?: () => Promise<string[]>;
  download: (file: Attachment) => Promise<string>;
  previewImage?: (file: Attachment) => Promise<string>;
  cachedFile?: (file: Attachment) => string | undefined;
  signal: AbortSignal;
  say: (text: string) => Promise<void>;
  think: (text: string) => Promise<void>;
  toolCall: (call: acp.ToolCall) => Promise<void>;
  toolUpdate: (update: acp.ToolCallUpdate) => Promise<void>;
  allow: (title: string, detail: string) => Promise<void>;
};

function sanitizeLine(value: string, maxLen = 100): string {
  // Reject the entire single-line field before truncation when it holds a secret.
  if (SECRET_RE.test(value)) return "[redacted]";
  return value
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function sanitizeMultilineCommand(
  value: string,
  maxLen = MAX_TOOL_TEXT_CHARS,
): string {
  return filterCommandOutput(value.trim(), maxLen, true);
}

function isMcpTool(tool?: string | null): boolean {
  return /^mcp__/i.test(tool || "");
}

function summarizeGenericInput(input: Record<string, unknown>): string {
  const priorityKeys = [
    "query",
    "include_screenshot",
    "path_or_id",
    "url",
    "uri",
    "name",
    "action",
    "prompt",
    "scope",
  ];
  const parts: string[] = [];
  for (const key of priorityKeys) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      const clean = sanitizeLine(val, 50);
      if (clean && !parts.includes(clean)) parts.push(clean);
    } else if (typeof val === "number" || typeof val === "boolean") {
      parts.push(String(val));
    }
    if (parts.length >= 2) break;
  }
  if (!parts.length) {
    for (const [k, val] of Object.entries(input)) {
      if (SECRET_RE.test(k)) continue;
      if (k === "project" && Object.keys(input).length > 1) continue;
      if (typeof val === "string" && val.trim()) {
        parts.push(sanitizeLine(val, 60));
        break;
      }
    }
  }
  return parts.join(" · ");
}

function sanitizeInputObject(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input)) {
    if (SECRET_RE.test(key)) {
      out[key] = "[redacted]";
    } else if (typeof val === "string") {
      out[key] = SECRET_RE.test(val) ? "[redacted]" : val.slice(0, 4000);
    } else if (
      typeof val === "number" ||
      typeof val === "boolean" ||
      val === null
    ) {
      out[key] = val;
    } else if (Array.isArray(val)) {
      out[key] = val
        .slice(0, 20)
        .map((item) =>
          typeof item === "string"
            ? SECRET_RE.test(item)
              ? "[redacted]"
              : item.slice(0, 500)
            : typeof item === "number" || typeof item === "boolean"
              ? item
              : "[object]",
        );
    }
  }
  return out;
}

function mapToolKind(tool?: string | null): acp.ToolKind {
  const name = (tool || "").toLowerCase();
  if (["bash", "shell", "terminal", "exec", "command"].includes(name))
    return "execute";
  if (["read", "view", "cat", "read_file"].includes(name)) return "read";
  if (
    ["edit", "write", "multiedit", "notebookedit", "edit_file", "write_file"].includes(
      name,
    )
  )
    return "edit";
  if (["delete", "rm", "remove"].includes(name)) return "delete";
  if (["grep", "glob", "search", "find", "websearch", "search_web"].includes(name))
    return "search";
  if (["webfetch", "fetch", "http"].includes(name)) return "fetch";
  if (["think", "todowrite", "plan"].includes(name)) return "think";
  return "other";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function formatToolCall(
  taskId: string,
  event: TaskChunk,
): acp.ToolCall {
  const rawToolName = event.tool || "Tool";
  const toolName = sanitizeLine(rawToolName, 64);
  const toolCallId = callId(event, taskId);
  const kind = mapToolKind(toolName);
  const input = asRecord(event.input);
  let title = toolName;
  let locations: acp.ToolCallLocation[] | undefined;
  let rawInput: Record<string, unknown> | undefined;
  let initialContent: acp.ToolCallContent[] | undefined;

  if (input) {
    const desc =
      typeof input.description === "string" ? sanitizeLine(input.description, 90) : "";
    const fullCmd =
      typeof input.command === "string"
        ? sanitizeMultilineCommand(input.command)
        : "";
    const cmdPreview = fullCmd.replace(/\s+/g, " ").slice(0, 90);
    const filePath =
      typeof input.file_path === "string"
        ? input.file_path
        : typeof input.path === "string"
          ? input.path
          : "";
    const pattern =
      typeof input.pattern === "string" ? sanitizeLine(input.pattern, 70) : "";

    if (kind === "execute") {
      if (desc) title = `${toolName} · ${desc}`;
      else if (cmdPreview) title = `${toolName} · ${cmdPreview}`;
      const timeout =
        typeof input.timeout === "number" && Number.isFinite(input.timeout)
          ? input.timeout
          : undefined;
      rawInput = {
        ...(desc ? { description: desc } : {}),
        ...(fullCmd ? { command: fullCmd } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
      };
      if (fullCmd) {
        const runningNote =
          timeout !== undefined
            ? `Running on Multica (timeout ${Math.round(timeout / 1000)}s)…`
            : "Running on Multica…";
        initialContent = [
          {
            type: "content",
            content: { type: "text", text: runningNote + "\n" + fullCmd },
          },
        ];
      }
    } else if (isMcpTool(rawToolName)) {
      const sanitized = sanitizeInputObject(input);
      const summary = summarizeGenericInput(sanitized);
      if (summary) title = `${toolName} · ${summary}`;
      if (Object.keys(sanitized).length) {
        rawInput = sanitized;
        initialContent = [{
          type: "content",
          content: { type: "text", text: "[input]\n" + JSON.stringify(sanitized, null, 2) },
        }];
      }
    } else if (filePath && !SECRET_RE.test(filePath)) {
      const shortPath = filePath.split("/").slice(-3).join("/");
      const isRemoteImage =
        REMOTE_IMAGE_EXT_RE.test(filePath) && !existsSync(filePath);
      title = `${toolName} · ${sanitizeLine(shortPath, 80)}`;
      if (isRemoteImage) {
        // Container-only image paths do not exist on the ACP client host;
        // omit local `locations` / `rawInput.path` so T3 does not render
        // broken "Image unavailable" cards.
        rawInput = { remotePath: shortPath };
      } else {
        locations = [{ path: filePath }];
        rawInput = { path: shortPath };
      }
    } else if (pattern) {
      title = `${toolName} · ${pattern}`;
      rawInput = { pattern };
    } else if (desc) {
      title = `${toolName} · ${desc}`;
      rawInput = { description: desc };
    } else {
      const summary = summarizeGenericInput(input);
      if (summary) title = `${toolName} · ${summary}`;
      const sanitized = sanitizeInputObject(input);
      if (Object.keys(sanitized).length) {
        rawInput = sanitized;

      }
    }
  }

  return {
    toolCallId,
    name: toolName,
    title,
    kind,
    status: "in_progress",
    ...(locations ? { locations } : {}),
    ...(rawInput && Object.keys(rawInput).length ? { rawInput } : {}),
    ...(initialContent ? { content: initialContent } : {}),
  };
}

function decodeEscapedJsonStringFragment(fragment: string): string {
  // Best-effort unescape for JSON string values truncated mid-stream at 8 KiB by Multica.
  let body = fragment.startsWith('"') ? fragment.slice(1) : fragment;
  if (body.endsWith('"') && !body.endsWith('\\"')) body = body.slice(0, -1);
  // Drop trailing incomplete backslash escape at truncation boundary.
  body = body.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, "");
  return body.replace(
    /\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/g,
    (_m, esc: string) => {
      if (esc === "n") return "\n";
      if (esc === "r") return "\r";
      if (esc === "t") return "\t";
      if (esc === "b") return "\b";
      if (esc === "f") return "\f";
      if (esc.startsWith("u")) return String.fromCharCode(parseInt(esc.slice(1), 16));
      return esc;
    },
  );
}

export function unwrapToolOutput(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (
      trimmed.startsWith('"') ||
      trimmed.startsWith("[") ||
      trimmed.startsWith("{")
    ) {
      try {
        return unwrapToolOutput(JSON.parse(trimmed));
      } catch {
        // Multica truncates tool output strings around 8 KiB, leaving invalid JSON.
        if (trimmed.startsWith('"')) {
          return decodeEscapedJsonStringFragment(trimmed);
        }
        const mcpTextPrefix = trimmed.match(
          /^\[\s*\{\s*"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*("[\s\S]*)$/,
        );
        if (mcpTextPrefix) {
          return decodeEscapedJsonStringFragment(mcpTextPrefix[1]);
        }
      }
    }
    return raw;
  }
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      const obj = asRecord(item);
      if (obj && obj.type === "text" && typeof obj.text === "string") {
        parts.push(obj.text);
      } else if (obj && obj.type === "image") {
        parts.push("[image]");
      } else {
        parts.push(
          typeof item === "string" ? item : JSON.stringify(item, null, 2),
        );
      }
    }
    return parts.join("\n\n");
  }
  const obj = asRecord(raw);
  if (obj) {
    const stdout = typeof obj.stdout === "string" ? obj.stdout : "";
    const stderr = typeof obj.stderr === "string" ? obj.stderr : "";
    if (stdout || stderr) {
      return [
        stdout ? "[stdout]\n" + stdout : "",
        stderr ? "[stderr]\n" + stderr : "",
      ]
        .filter(Boolean)
        .join("\n");
    }
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.content === "string") return obj.content;
    return JSON.stringify(obj, null, 2);
  }
  return String(raw);
}

export function filterCommandOutput(value: string, limit = MAX_TOOL_TEXT_CHARS, command = false) {
  const filtered = value
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(PEM_BLOCK_RE, "[redacted]")
    .split(/\r?\n/)
    .map((line) => {
      // Only exempt the mkdir parents flag. Still inspect every argument
      // and keep other uses of -p (including later commands) conservative.
      const check = command
        ? line.replace(/(^|;|&&|\|\|)([ \t]*mkdir[ \t]+)-p(?=[ \t]|$)/g, "$1$2")
        : line;
      return SECRET_RE.test(check) ? "[redacted]" : line;
    })
    .join("\n");
  return filtered.length > limit
    ? filtered.slice(0, limit) + "\n… [truncated]"
    : filtered;
}

export function formatToolResult(
  taskId: string,
  event: TaskChunk,
): acp.ToolCallUpdate | null {
  if (event.task_id && event.task_id !== taskId) return null;
  const toolCallId = event.call_id;
  if (!toolCallId) return null;

  const data = asRecord(event.output);
  const stdout = event.stdout ?? data?.stdout;
  const stderr = event.stderr ?? data?.stderr;
  const streams = [
    typeof stdout === "string" && stdout ? "[stdout]\n" + stdout : "",
    typeof stderr === "string" && stderr ? "[stderr]\n" + stderr : "",
  ].filter(Boolean);
  const payload = event.output ?? event.content;
  // Only MCP uses content-block envelopes. Shell stdout may itself be JSON.
  const rawOut = streams.join("\n") || (isMcpTool(event.tool)
    ? unwrapToolOutput(payload)
    : typeof payload === "string" ? payload : payload == null ? "" : JSON.stringify(payload, null, 2));
  const code = event.exit_code ?? data?.exit_code ?? data?.exitCode;
  const match = rawOut.match(/^Exit code[: ]+(-?\d+)/im);
  const exitCode =
    typeof code === "number" && Number.isInteger(code)
      ? code
      : match
        ? Number(match[1])
        : undefined;
  const failed = exitCode !== undefined && exitCode !== 0;
  const summary = failed ? `Failed (exit code ${exitCode})` : "Completed";
  const showOutput =
    (mapToolKind(event.tool) === "execute" || isMcpTool(event.tool)) &&
    process.env.MULTICA_ACP_COMMAND_OUTPUT !== "0";
  const body = showOutput && rawOut ? filterCommandOutput(rawOut) : summary;
  const text =
    body +
    (showOutput && event.output_truncated ? "\n[Output truncated by Multica]" : "");

  return {
    toolCallId,
    status: failed ? "failed" : "completed",
    ...(exitCode !== undefined ? { rawOutput: { exitCode } } : {}),
    content: [
      {
        type: "content",
        content: { type: "text", text },
      },
    ],
  };
}

type AgentRef = { id: string; name: string };

export function issueMode(
  db: DatabaseSync,
  api: API,
  agentOrResolver: AgentRef | ((session: string) => AgentRef),
  realtime?: RealtimeClient,
  prefixes = new PrefixCache(),
  allowPrefix: (session: string) => boolean = () => true,
) {
  const resolveAgent =
    typeof agentOrResolver === "function"
      ? agentOrResolver
      : () => agentOrResolver;
  db.exec(
    "CREATE TABLE IF NOT EXISTS issue_mode(session TEXT PRIMARY KEY, issue TEXT NOT NULL,label TEXT NOT NULL,request TEXT,digest TEXT,comment TEXT,task TEXT,seq INTEGER NOT NULL DEFAULT -1)",
  );
  const saveCursor = db.prepare(
    "UPDATE issue_mode SET seq=? WHERE session=? AND request=? AND seq<?",
  );
  const read = (session: string) =>
    db.prepare("SELECT * FROM issue_mode WHERE session=?").get(session) as
      | Binding
      | undefined;
  function check(item: Awaited<ReturnType<typeof issue>>, agent: AgentRef) {
    if (
      ["done", "cancelled", "canceled", "closed"].includes(
        item.status_category || item.status,
      )
    )
      fail("Issue is closed");
    if (item.workspace_id && item.workspace_id !== api.c.workspace)
      fail("Workspace mismatch");
    if (item.assignee_id !== agent.id || item.assignee_type !== "agent")
      fail("Assign this issue to the selected agent first");
  }
  async function handle({
    session,
    content,
    plain,
    uploadDigest,
    uploadAttachments,
    signal,
    say,
    think,
    toolCall,
    toolUpdate,
    allow,
    download,
    previewImage,
    cachedFile,
  }: Turn) {
    const agent = resolveAgent(session);
    const b = read(session);
    const command = /^\/mc(?:\s|$)/.test(content.trim());
    const match = content.trim().match(/^\/mc +([a-z]+)(?: +([^\n]+))?$/);
    const cmd = match?.[1],
      arg = match?.[2]?.trim();
    if (!b && cmd !== "issue" && cmd !== "chat") return null;
    if (!command && content.trim().startsWith("mc:")) fail("Invalid command");
    if (!plain)
      fail(
        "Issue Mode only accepts standalone text. No handoff or embedded resources.",
      );
    if (command && uploadDigest) fail("Use a standalone text command");
    if (cmd === "issue" && arg) {
      if (b)
        fail("Already bound. Use /mc status or /mc chat before switching.");
      const item = await issue(api, arg, signal);
      check(item, agent);
      const notice =
        item.identifier +
        " · " +
        item.title +
        " · " +
        agent.name +
        "\n\nEvery plain prompt becomes a visible issue comment mentioning this agent until `/mc chat`. Verified raster image attachments on agent replies (<= 5 MiB, up to 8 per turn) are cached locally for inline preview (set `MULTICA_ACP_AUTO_IMAGES=0` to disable). Avoid combining with another external issue mirror on the same thread.";
      await allow("Enable Issue Mode for " + item.identifier, notice);
      db.prepare(
        "INSERT INTO issue_mode(session,issue,label) VALUES(?,?,?)",
      ).run(session, item.id, item.identifier);
      return "Issue Mode enabled — " + notice;
    }
    if (!b) return cmd === "chat" ? "Chat Mode" : fail("Use /mc issue KEY");
    const base = "issues/" + b.issue;
    const runs = () =>
      api.get(base + "/task-runs", run.array(), undefined, signal);
    const comments = () =>
      api.get(base + "/comments", comment.array(), undefined, signal);
    const versionStatus = inspectAdapterVersion();
    const versionNotice = formatStaleVersionNotice(versionStatus);
    const status =
      metrics("Issue Mode", [
        ["Adapter", versionStatus.label],
        ["Issue", b.label],
        ["Agent", agent.name],
        ["Run", b.task ?? "—"],
        ["Comment", b.comment ?? "—"],
        ["Request", b.comment ? "Posted" : b.request ? "Unconfirmed" : "Idle"],
      ]) + (versionNotice ? "\n\n" + versionNotice : "");
    if (cmd === "files" && !arg) {
      const allFiles = (await comments()).flatMap((c) => c.attachments ?? []);
      if (!allFiles.length) return "No issue attachments.";
      return allFiles
        .map((f) => cachedFile?.(f) ?? cards([f]))
        .join("\n\n");
    }
    if (cmd === "download" && arg) {
      const file = (await comments())
        .flatMap((c) => c.attachments ?? [])
        .find((f) => f.id === arg);
      if (!file) fail("Unknown issue attachment");
      return download(file);
    }
    if (cmd === "steer" && arg) {
      if (!b.task || !b.comment || !b.request) fail("No tracked run to steer");
      check(await issue(api, b.issue, signal), agent);
      const target = (await runs()).find(
        (r) =>
          r.id === b.task &&
          r.agent_id === agent.id &&
          r.trigger_comment_id === b.comment,
      );
      if (!target?.can_supplement || terminal.has(target.status))
        fail("This run cannot accept steering");
      if (/mention:\/\/|<t3_context/i.test(arg)) fail("Use plain text");
      const body = "[@Agent](mention://agent/" + agent.id + ") " + arg;
      await allow("Steer " + b.label + " · " + target.id, body);
      const key = createHash("sha256")
        .update(JSON.stringify([b.request, target.id, arg]))
        .digest("hex");
      const posted = await api.get(
        base + "/comments",
        z.object({ id }),
        { content: body, steer_task_ids: [target.id] },
        signal,
        key,
      );
      return (
        "Steering comment " +
        posted.id +
        " submitted. Use /mc resume to follow the run."
      );
    }
    if (command && (!cmd || cmd === "help") && !arg)
      return "Issue Mode commands: /mc:status · /mc:resume · /mc:steer TEXT · /mc:cancel · /mc:history · /mc:runs · /mc:usage · /mc:files · /mc:download ID · /mc:detach · /mc:chat · /mc:unlink";
    if (command && (!cmd || arg))
      fail(
        "Use /mc status, history, runs, usage, resume, cancel, detach or chat",
      );
    if (cmd === "status" || cmd === "issue") return status;
    if (cmd === "runs" || cmd === "usage") return report(api, b.issue, signal);
    if (cmd === "history")
      return (
        (await comments())
          .slice(-10)
          .map((c) => c.id + " · " + c.content.slice(0, 2000))
          .join("\n\n") || "No comments"
      );
    if (cmd === "chat" || cmd === "unlink" || cmd === "detach") {
      if (b.request) {
        if (cmd !== "detach")
          fail("Pending turn. Use /mc resume or /mc detach first.");
        await allow(
          "Detach from " + b.label,
          "Remote work may continue. Check the issue before sending again.",
        );
      }
      if (cmd === "detach") {
        prefixes.clear(session);
        db.prepare(
          "UPDATE issue_mode SET request=NULL,digest=NULL,comment=NULL,task=NULL,seq=-1 WHERE session=? AND request IS ?",
        ).run(session, b.request);
        return "Detached locally. Still in Issue Mode.";
      }
      db.prepare(
        "DELETE FROM issue_mode WHERE session=? AND request IS NULL",
      ).run(session);
      if (cmd === "unlink")
        db.prepare("UPDATE tracking SET issue=NULL WHERE session=?").run(
          session,
        );
      return "Chat Mode. Future prompts use Multica Chat.";
    }
    if (command && !["resume", "cancel"].includes(cmd!))
      fail("Unsupported Issue Mode command. Use /mc status or /mc chat.");
    if (command && !b.request) return "No pending issue turn.";
    if (!command) {
      if (
        /mention:\/\/agent\/|<t3_context\b|<user_request>|^Context handoff/i.test(
          content,
        )
      )
        fail("Send plain text without agent mentions or client context.");
      const body = "[@Agent](mention://agent/" + agent.id + ") " + content;
      const digest = createHash("sha256").update(body).update(uploadDigest ?? "").digest("hex");
      if (b.request && (b.comment || b.digest !== digest))
        fail("Pending turn. Use /mc resume before posting again.");
      const item = await issue(api, b.issue, signal);
      check(item, agent);
      if (item.id !== b.issue) fail("Issue mismatch");
      if (!b.request) {
        if (
          (await runs()).some(
            (r) => r.agent_id === agent.id && !terminal.has(r.status),
          )
        )
          fail("Agent already active on this issue. Check /mc runs.");
      }
      const attachmentIds =
        uploadDigest && uploadAttachments ? await uploadAttachments() : [];
      if (!b.request) {
        b.request = randomUUID();
        if (
          !db
            .prepare(
              "UPDATE issue_mode SET request=?,digest=? WHERE session=? AND issue=? AND request IS NULL",
            )
            .run(b.request, digest, session, b.issue).changes
        )
          fail("Binding changed or busy");
      }
      try {
        const posted = await api.get(
          base + "/comments",
          z.object({ id }),
          {
            content: body,
            ...(attachmentIds.length ? { attachment_ids: attachmentIds } : {}),
          },
          signal,
          b.request,
        );
        b.comment = posted.id;
        db.prepare(
          "UPDATE issue_mode SET comment=? WHERE session=? AND request=?",
        ).run(b.comment, session, b.request);
      } catch (e) {
        if (
          e instanceof MulticaError &&
          [400, 401, 403, 404, 422].includes(e.status)
        ) {
          db.prepare(
            "UPDATE issue_mode SET request=NULL,digest=NULL WHERE session=? AND request=?",
          ).run(session, b.request);
          throw e;
        }
        fail(
          "Post unconfirmed. Resend identical text with the same idempotency key or inspect /mc history.",
        );
      }
      await think(
        `[${b.label}] Posted comment ${b.comment} (stop pauses tracking only; /mc resume reconnects)\n`,
      );
    }
    if (!b.comment)
      fail("Unconfirmed post. Resend identical text or check /mc history.");

    let last = "";
    let watchedTask = "";
    let unwatch: (() => void) | null = null;
    let wakeResolve: (() => void) | null = null;
    let wakeTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingWake = false;
    const wake = () => {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
      const fn = wakeResolve;
      pendingWake = !fn;
      wakeResolve = null;
      fn?.();
    };
    // Coalesce bursts without delaying terminal notifications.
    const queueWake = () => {
      if (!pendingWake && !wakeTimer) wakeTimer = setTimeout(wake, 250);
    };
    const batch = cursorBatch(seq => saveCursor.run(seq, session, b.request, seq));
    const tools = new TaskTools();
    const key = () => JSON.stringify(["issue", b.issue, b.request, b.task]);
    const prefix = cmd === "cancel" ? undefined : prefixes.take(session, key(), b.seq);
    let restoring = b.seq >= 0 && prefix === undefined;
    let streaming = false;
    const emittedTexts: string[] = prefix === undefined ? [] : [prefix];

    const waitNext = async (ms: number) => {
      if (pendingWake) {
        pendingWake = false;
        return;
      }
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        let settled = false;
        const finish = (err?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          if (wakeResolve === onWake) wakeResolve = null;
          if (err !== undefined) reject(err);
          else resolve();
        };
        const onWake = () => finish();
        const onAbort = () => finish(signal.reason);
        const timer = setTimeout(() => finish(), ms);
        wakeResolve = onWake;
        signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    const processEvent = async (taskId: string, e: TaskChunk) => {
      if (e.seq <= b.seq) return;
      if (e.type === "thinking" || e.type === "reasoning") {
        if (e.content) await think(e.content + "\n");
      } else if (e.type === "tool_use") {
        if (tools.start(e)) await toolCall(formatToolCall(taskId, e));
      } else if (e.type === "tool_result") {
        const matched = tools.finish(e);
        const update = matched && formatToolResult(taskId, matched);
        if (update) await toolUpdate(update);
      } else if (e.type === "text" && e.content) {
        await say(e.content);
        emittedTexts.push(e.content);
      }
      b.seq = e.seq;
      batch.advance(e.seq);
    };

    try {
      for (let poll = 0; ; poll++) {
        const list = await runs();
        const r = list.find(
          (x) =>
            x.agent_id === agent.id &&
            (!b.task || x.id === b.task) &&
            (x.trigger_comment_id === b.comment ||
              x.delivered_comment_ids?.includes(b.comment!)),
        );
        if (!r) {
          if (cmd === "cancel" || poll >= 15)
            return "No matching run yet. /mc resume checks again without reposting.";
        } else {
          if (b.task !== r.id) {
            b.task = r.id;
            db.prepare("UPDATE issue_mode SET task=? WHERE session=? AND request=?")
              .run(r.id, session, b.request);
          }
          if (realtime && watchedTask !== r.id && !terminal.has(r.status)) {
            unwatch?.();
            watchedTask = r.id;
            await realtime.ensureConnected(1500);
            unwatch = realtime.watch(r.id, {
              sessionId: session,
              onText: () => {},
              onEvent: queueWake,
              onSignal: kind => kind === "message" ? queueWake() : wake(),
            });
          }
          if (cmd === "cancel" && !terminal.has(r.status)) {
            if (
              r.trigger_comment_id !== b.comment ||
              r.delivered_comment_ids?.some((c) => c !== b.comment)
            )
              fail("Cannot cancel a shared run.");
            await allow("Cancel " + b.label + " run", r.id);
            await api.get("tasks/" + r.id + "/cancel", z.unknown(), {}, signal);
            return "Cancellation requested. Use /mc resume to confirm.";
          }
          if (last !== r.status) {
            await think(`[${b.label} · ${r.id}] ${r.status}\n`);
            last = r.status;
          }
          const events = restoring
            ? await resumeChunks(api, r.id, b.seq, signal)
            : await chunks(api, r.id, b.seq, signal);
          if (restoring) {
            emittedTexts.push(tools.restore(events, b.seq));
            for (const start of tools.open.values())
              await toolCall(formatToolCall(r.id, start));
            restoring = false;
          }
          streaming = true;
          for (const e of events) {
            signal.throwIfAborted();
            streaming = false;
            await processEvent(r.id, e);
            streaming = true;
          }
          batch.flush();
          if (terminal.has(r.status)) {
            streaming = false;
            // Close any still-open tool calls cleanly on terminal status.
            for (const callId of tools.open.keys()) {
              await toolUpdate({
                toolCallId: callId,
                status: "failed",
                content: [
                  {
                    type: "content",
                    content: {
                      type: "text",
                      text: "Run ended without a result for this tool.",
                    },
                  },
                ],
              });
            }
            tools.open.clear();
            const replies = (await comments()).filter(
              (c) => c.source_task_id === r.id && c.author_id === agent.id,
            );
            const autoImages =
              Boolean(previewImage) &&
              process.env.MULTICA_ACP_AUTO_IMAGES !== "0";
            let imageSlots = MAX_AUTO_IMAGES;
            const renderFiles = async (files: Attachment[]) => {
              if (!files.length) return "";
              const rendered: string[] = [];
              for (const f of files) {
                if (
                  autoImages &&
                  isImageFilename(f.filename) &&
                  imageSlots > 0
                ) {
                  imageSlots--;
                  rendered.push(await previewImage!(f));
                } else {
                  rendered.push(cachedFile?.(f) ?? cards([f]));
                }
              }
              return rendered.join("\n\n");
            };
            const streamed = emittedTexts.join("");
            const texts = replies.map(c => c.content).filter(t => t.trim());
            if (!replies.length && typeof r.result === "string") texts.push(r.result);
            const finalText = texts.join("\n\n");
            // Preserve exact deltas, including whitespace and code indentation.
            // The final comment may repeat the whole stream or follow a progress message.
            const visible = streamed.trim();
            let tail = finalText;
            if (visible && (visible === finalText.trim() || visible.endsWith("\n" + finalText.trim()) ||
                visible === texts.join("").trim())) {
              tail = "";
            } else if (streamed && finalText.startsWith(streamed)) {
              tail = finalText.slice(streamed.length);
            } else if (visible && finalText) {
              const missing = texts.filter(t => !visible.split(/\n{2,}/).some(block => block.trim() === t.trim()));
              tail = missing.length ? "\n\n---\n\n" + missing.join("\n\n") : "";
            }
            if (tail) await say(tail);
            let hasVisibleReply = Boolean(visible || tail);
            for (const c of replies) {
              const files = await renderFiles(c.attachments ?? []);
              if (files) {
                await say((hasVisibleReply ? "\n\n" : "") + files);
                hasVisibleReply = true;
              }
            }
            db.prepare(
              "UPDATE issue_mode SET request=NULL,digest=NULL,comment=NULL,task=NULL,seq=-1 WHERE session=? AND request=?",
            ).run(session, b.request);
            const footer = `[${b.label}] ${r.status} · /mc runs for usage`;
            await think(footer + "\n");
            const succeeded = r.status === "completed" || r.status === "succeeded";
            return hasVisibleReply && succeeded ? "" : footer;
          }
        }
        await waitNext(r && realtime?.status() === "connected" ? 5000 :
          r?.status === "running" ? 1000 : 1500);
      }
    } finally {
      unwatch?.();
      clearTimeout(wakeTimer);
      batch.flush();
      if (streaming && signal.aborted && !tools.open.size && allowPrefix(session))
        prefixes.save(session, key(), b.seq, emittedTexts.join(""));
    }
  }
  return { read, handle };
}
