import {cell, metrics, table, tokenRows} from "./markdown.js";
import { RequestError } from "@agentclientprotocol/sdk";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { z } from "zod";

export const home =
  process.env.MULTICA_ACP_HOME || join(homedir(), ".multica-acp");
export function config(opts?: {
  workspace?: string;
  requireWorkspace?: boolean;
}) {
  const file =
    process.env.MULTICA_ACP_CONFIG ||
    join(homedir(), ".multica", "config.json");
  const c = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const override = process.env.MULTICA_SERVER_URL;
  const server = new URL(override || c.server_url || "https://api.multica.ai");
  if (
    server.protocol !== "https:" &&
    !(
      server.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(server.hostname)
    )
  )
    throw Error("HTTPS required except on loopback");
  if (server.username || server.password || server.search || server.hash)
    throw Error("Invalid server URL");
  const token =
    process.env.MULTICA_TOKEN ||
    (!override ||
    (c.server_url && new URL(c.server_url).origin === server.origin)
      ? c.token
      : undefined);
  const workspace =
    opts?.workspace || process.env.MULTICA_WORKSPACE_ID || c.workspace_id || "";
  const requireWorkspace = opts?.requireWorkspace ?? true;
  if (!token || (requireWorkspace && !workspace))
    throw Error(
      "Run multica login and select a workspace, or supply MULTICA_TOKEN and MULTICA_WORKSPACE_ID",
    );
  return { server: server.href.replace(/\/$/, ""), token, workspace };
}
const id = z.string().regex(/^[\w-]+$/);
const workspaceSchema = z.object({
  id,
  name: z.string(),
  slug: z.string().nullish(),
});
export type Workspace = z.infer<typeof workspaceSchema>;
const agent = z.object({
  id,
  name: z.string(),
  runtime_availability: z.string().nullish(),
});
export type Agent = z.infer<typeof agent>;
const uploadedAttachment = z.object({
  id,
  filename: z.string(),
  content_type: z.string().nullish(),
  size_bytes: z.coerce.number().int().nonnegative().nullish(),
  download_url: z.string().nullish(),
  markdown_url: z.string().nullish(),
});
export type UploadedAttachment = z.infer<typeof uploadedAttachment>;
const message = z.object({
  id,
  attachments: z
    .array(
      z.object({
        id,
        filename: z.string(),
        size_bytes: z.coerce.number().int().nonnegative().nullish(),
      }),
    )
    .nullish(),
  role: z.string(),
  content: z.string(),
  task_id: z.string().nullish(),
  failure_reason: z.string().nullish(),
});
export type Message = z.infer<typeof message>;
export class MulticaError extends RequestError {
  constructor(
    readonly status: number,
    readonly resource: string,
    msg?: string,
  ) {
    super(
      -32000,
      msg ??
        (status === 404 && resource === "chat"
          ? "Remote Multica chat session was deleted or not found (HTTP 404)."
          : "Multica HTTP " +
            status +
            " on " +
            resource +
            ". Check login, workspace and agent permissions."),
    );
  }
}
export class API {
  constructor(readonly c = config()) {}
  async get<T>(
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    signal?: AbortSignal,
    idempotencyKey?: string,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(30000);
    const res = await fetch(this.c.server + "/api/" + path, {
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      method: body ? "POST" : "GET",
      headers: {
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        Authorization: "Bearer " + this.c.token,
        ...(this.c.workspace ? { "X-Workspace-ID": this.c.workspace } : {}),
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new MulticaError(res.status, path.split("/")[0]);
    const data = schema.safeParse(
      res.status === 204 ? undefined : await res.json(),
    );
    if (!data.success)
      throw new RequestError(-32000, "Unexpected Multica response format");
    return data.data;
  }
  workspaces() {
    return this.get("workspaces", workspaceSchema.array());
  }
  agents(signal?: AbortSignal) {
    return this.get("agents", agent.array(), undefined, signal);
  }
  create(agent_id: string, signal?: AbortSignal) {
    return this.get("chat/sessions", z.object({ id }), {
      agent_id,
      title: "ACP chat",
    }, signal);
  }
  history(session: string, signal?: AbortSignal) {
    return this.get(
      "chat/sessions/" + id.parse(session) + "/messages",
      message.array(),
      undefined,
      signal,
    );
  }
  pending(session: string, signal: AbortSignal) {
    return this.get(
      "chat/sessions/" + id.parse(session) + "/pending-task",
      z.object({
        status: z.string().optional(),
        task_id: id.optional(),
        queued_tasks: z.array(z.object({ task_id: id })).optional(),
      }),
      undefined,
      signal,
    );
  }
  async upload(
    bytes: Uint8Array,
    filename: string,
    mimeType: string,
    signal?: AbortSignal,
  ): Promise<UploadedAttachment> {
    const timeout = AbortSignal.timeout(60000);
    const form = new FormData();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append(
      "file",
      new Blob([copy], { type: mimeType || "application/octet-stream" }),
      filename,
    );
    const res = await fetch(this.c.server + "/api/upload-file", {
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      method: "POST",
      headers: {
        Authorization: "Bearer " + this.c.token,
        ...(this.c.workspace ? { "X-Workspace-ID": this.c.workspace } : {}),
      },
      body: form,
    });
    if (!res.ok) throw new MulticaError(res.status, "upload-file");
    const data = uploadedAttachment.safeParse(await res.json());
    if (!data.success)
      throw new RequestError(-32000, "Unexpected Multica upload response");
    return data.data;
  }
  send(
    session: string,
    content: string,
    signal: AbortSignal,
    attachmentIds?: readonly string[],
  ) {
    return this.get(
      "chat/sessions/" + id.parse(session) + "/messages",
      z.object({ task_id: id, message_id: id }),
      {
        content,
        ...(attachmentIds?.length ? { attachment_ids: [...attachmentIds] } : {}),
      },
      signal,
    );
  }
}

export function queueState(
  p: Awaited<ReturnType<API["pending"]>>,
  task: string,
) {
  const waiting = p.queued_tasks ?? [];
  const total = waiting.length + Number(Boolean(p.task_id));
  const index = waiting.findIndex((t) => t.task_id === task);
  const position =
    p.task_id === task
      ? 1
      : index < 0
        ? 0
        : index + 1 + Number(Boolean(p.task_id));
  const queued = position > 0 && (p.task_id !== task || p.status === "queued");
  const label = !total
    ? "Idle"
    : queued
      ? "Queued · " + position + " of " + total
      : (p.status ?? "Pending") + " · " + waiting.length + " waiting";
  return { queued, position, total, label };
}

const count = z.number().nonnegative();
export async function taskUsage(api: API, task: string, signal?: AbortSignal) {
  const { usage } = await api.get(
    "tasks/" + id.parse(task) + "/usage",
    z.object({
      usage: z.array(
        z.object({
          model: z.string(),
          input_tokens: count,
          output_tokens: count,
          cache_read_tokens: count,
          cache_write_tokens: count,
        }),
      ),
    }),
    undefined,
    signal,
  );
  return usage;
}

export async function usage(api: API, task: string, signal?: AbortSignal, detailed = false) {
  const usage = await taskUsage(api, task, signal);
  if (detailed) return usage.map(u => metrics("Token usage · " + cell(u.model),
    tokenRows(u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens)
  )).join("\n\n");
  return usage
    .map((u) =>
      [
        u.model,
        "input " + u.input_tokens,
        "output " + u.output_tokens,
        "cache read " + u.cache_read_tokens,
        "cache write " + u.cache_write_tokens,
      ].join(" · "),
    )
    .join("\n");
}
const taskChunk = z.object({
  task_id: id,
  seq: z.number().int(),
  type: z.string(),
  tool: z.string().nullish(),
  call_id: z.string().nullish(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  stdout: z.string().nullish(),
  stderr: z.string().nullish(),
  exit_code: z.number().int().nullish(),
  output_truncated: z.boolean().nullish(),
  content: z.string().nullish(),
});
export type TaskChunk = z.infer<typeof taskChunk>;
export async function chunks(
  api: API,
  task: string,
  seq: number,
  signal: AbortSignal,
) {
  const rows = await api.get(
    "tasks/" + id.parse(task) + "/messages" + (seq < 0 ? "" : "?since=" + seq),
    z.array(taskChunk),
    undefined,
    signal,
  );
  return rows
    .filter((r) => r.task_id === task && r.seq > seq)
    .sort((a, b) => a.seq - b.seq);
}
// A resume needs the prefix, even if the endpoint returns it in pages.
// chunks() filters out repeated rows, so an empty page also stops a stalled read.
export async function resumeChunks(
  api: API,
  task: string,
  cursor: number,
  signal: AbortSignal,
) {
  const rows = await chunks(api, task, -1, signal);
  while (rows.length && rows[rows.length - 1].seq <= cursor) {
    const page = await chunks(api, task, rows[rows.length - 1].seq, signal);
    if (!page.length) break;
    for (const row of page) rows.push(row);
  }
  return rows;
}

export async function issue(api: API, key: string, signal: AbortSignal) {
  if (!/^[\w-]+$/.test(key))
    throw new RequestError(-32000, "Specify an issue key or UUID");
  return api.get(
    "issues/" + key,
    z.object({
      id,
      identifier: z.string(),
      workspace_id: id.optional(),
      assignee_id: id.nullish(),
      assignee_type: z.string().nullish(),
      status_category: z.string().nullish(),
      title: z.string(),
      status: z.string(),
    }),
    undefined,
    signal,
  );
}
export async function report(api: API, key: string, signal: AbortSignal) {
  const item = await issue(api, key, signal);
  const base = "issues/" + item.id;
  const runs = await api.get(
    base + "/task-runs",
    z.array(z.object({ id, status: z.string() })),
    undefined,
    signal,
  );
  const u = await api.get(
    base + "/usage",
    z.object({
      total_input_tokens: count,
      total_output_tokens: count,
      total_cache_read_tokens: count,
      total_cache_write_tokens: count,
      unreported_task_count: count,
    }),
    undefined,
    signal,
  );
  return [
    "### " + cell(item.identifier) + " · " + cell(item.status) + "\n\n" + cell(item.title),
    metrics("Issue tokens", [
      ...tokenRows(u.total_input_tokens, u.total_output_tokens, u.total_cache_read_tokens, u.total_cache_write_tokens),
      ["Unreported runs", u.unreported_task_count],
    ]),
    runs.length ? table(["Run", "Status"], runs.slice(0, 10).map(r => [r.id, r.status])) : "No runs yet.",
  ].join("\n\n");
}
