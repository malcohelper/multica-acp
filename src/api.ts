import { RequestError } from "@agentclientprotocol/sdk";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { z } from "zod";

export const home =
  process.env.MULTICA_ACP_HOME || join(homedir(), ".multica-acp");
export function config() {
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
  const workspace = process.env.MULTICA_WORKSPACE_ID || c.workspace_id;
  if (!token || !workspace)
    throw Error(
      "Run multica login and select a workspace, or supply MULTICA_TOKEN and MULTICA_WORKSPACE_ID",
    );
  return { server: server.href.replace(/\/$/, ""), token, workspace };
}
const id = z.string().regex(/^[\w-]+$/);
const agent = z.object({
  id,
  name: z.string(),
  runtime_availability: z.string().nullish(),
});
const message = z.object({
  id,
  role: z.string(),
  content: z.string(),
  task_id: z.string().nullish(),
  failure_reason: z.string().nullish(),
});
export type Message = z.infer<typeof message>;
export class API {
  constructor(readonly c = config()) {}
  async get<T>(
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(30000);
    const res = await fetch(this.c.server + "/api/" + path, {
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + this.c.token,
        "X-Workspace-ID": this.c.workspace,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok)
      throw new RequestError(
        -32000,
        "Multica HTTP " +
          res.status +
          " on " +
          path.split("/")[0] +
          ". Check login, workspace and agent permissions.",
      );
    const data = schema.safeParse(await res.json());
    if (!data.success)
      throw new RequestError(-32000, "Unexpected Multica response format");
    return data.data;
  }
  agents() {
    return this.get("agents", agent.array());
  }
  create(agent_id: string) {
    return this.get("chat/sessions", z.object({ id }), {
      agent_id,
      title: "ACP chat",
    });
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
  send(session: string, content: string, signal: AbortSignal) {
    return this.get(
      "chat/sessions/" + id.parse(session) + "/messages",
      z.object({ task_id: id, message_id: id }),
      { content },
      signal,
    );
  }
}
