#!/usr/bin/env node
import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { createInterface } from "node:readline/promises";
import { API, home, type Message } from "./api.js";

async function main() {
  const [command = "serve", flag, value] = process.argv.slice(2);
  if (["--help", "-h", "help"].includes(command)) {
    console.log(
      "multica-acp agents | setup [--agent ID_OR_NAME] | doctor | serve [--agent ID_OR_NAME]\nUses Multica CLI credentials. Text sent via ACP goes to the selected remote chat agent.",
    );
    return;
  }
  if (
    !["serve", "agents", "doctor", "setup"].includes(command) ||
    (flag && (flag !== "--agent" || !value)) ||
    process.argv.length > 5
  )
    throw new acp.RequestError(-32000, "Invalid command. See --help");
  const api = new API();
  const scope = JSON.stringify([api.c.server, api.c.workspace]);
  const file = join(home, "agent.json");
  if (command !== "serve") {
    const agents = await api.agents();
    if (command === "doctor") {
      console.log("Connected. Visible agents:", agents.length);
      return;
    }
    for (const a of agents)
      console.log(
        a.id,
        JSON.stringify(a.name),
        a.runtime_availability ?? "unknown",
      );
    if (command === "agents") return;
    let choice = value;
    if (!choice) {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        choice = (await rl.question("Agent ID or exact name: ")).trim();
      } finally {
        rl.close();
      }
    }
    const matches = agents.filter((a) => a.id === choice || a.name === choice);
    if (matches.length !== 1)
      throw new acp.RequestError(-32000, "Select one agent by ID");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ scope, agent: matches[0].id }), {
      mode: 0o600,
    });
    console.log("Saved. Use multica-acp serve in your ACP client.");
    return;
  }
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const choice =
    value ||
    process.env.MULTICA_ACP_AGENT ||
    (saved.scope === scope && saved.agent);
  if (!choice)
    throw new acp.RequestError(
      -32000,
      "Run multica-acp setup or pass --agent ID",
    );
  const matches = (await api.agents()).filter(
    (a) => a.id === choice || a.name === choice,
  );
  if (matches.length !== 1)
    throw new acp.RequestError(
      -32000,
      "Agent unavailable or ambiguous. Run multica-acp agents",
    );
  const agent = matches[0];
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import("node:sqlite");
  process.umask(0o077);
  const db = new DatabaseSync(join(home, "sessions.sqlite"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, scope TEXT, agent TEXT, cwd TEXT, remote TEXT)",
  );
  const loaded = new Map<string, string>();
  const active = new Map<string, AbortController>();
  db.exec(
    "CREATE TABLE IF NOT EXISTS transcript (session TEXT, id TEXT, role TEXT, content TEXT, PRIMARY KEY(session,id))",
  );
  function cache(session: string, history: Message[]) {
    if (process.env.MULTICA_ACP_CACHE !== "1") return;
    const put = db.prepare("INSERT OR REPLACE INTO transcript VALUES(?,?,?,?)");
    db.exec("BEGIN");
    try {
      for (const m of history) put.run(session, m.id, m.role, m.content);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  const stream = acp.ndJsonStream(
    Writable.toWeb(process.stdout),
    Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
  );
  const app = acp.agent();
  async function emit(sessionId: string, m: Message) {
    if (!["assistant", "user"].includes(m.role) || !m.content) return;
    await conn.client.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate:
          m.role === "user" ? "user_message_chunk" : "agent_message_chunk",
        content: { type: "text", text: m.content },
      },
    });
  }
  async function restore(sessionId: string, cwd: string, replay: boolean) {
    const row = db
      .prepare(
        "SELECT remote FROM sessions WHERE id=? AND scope=? AND agent=? AND cwd=?",
      )
      .get(sessionId, scope, agent.id, cwd);
    if (!row)
      throw new acp.RequestError(
        -32000,
        "Unknown session for this workspace, directory or agent",
      );
    const remote = String(row.remote);
    const history = await api.history(remote);
    cache(sessionId, history);
    if (replay) for (const m of history) await emit(sessionId, m);
    loaded.set(sessionId, remote);
    return {};
  }
  app
    .onRequest("initialize", async () => {
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { embeddedContext: true },
          sessionCapabilities: { resume: {} },
        },
        authMethods: [],
      };
    })
    .onRequest("session/new", async ({ params: { cwd } }) => {
      const sessionId = randomUUID();
      const remote = (await api.create(agent.id)).id;
      db.prepare("INSERT INTO sessions VALUES(?,?,?,?,?)").run(
        sessionId,
        scope,
        agent.id,
        cwd,
        remote,
      );
      loaded.set(sessionId, remote);
      return { sessionId };
    })
    .onRequest("session/load", async ({ params: { sessionId, cwd } }) => {
      return restore(sessionId, cwd, true);
    })
    .onRequest("session/resume", async ({ params: { sessionId, cwd } }) =>
      restore(sessionId, cwd, false),
    )
    .onNotification("session/cancel", ({ params: { sessionId } }) => {
      active.get(sessionId)?.abort();
    })
    .onRequest("session/prompt", async ({ params: { sessionId, prompt } }) => {
      const remote = loaded.get(sessionId);
      if (!remote || active.has(sessionId))
        throw new acp.RequestError(-32000, "Session missing or busy");
      const content = prompt
        .map((p) => {
          if (p.type === "text") return p.text;
          if (p.type === "resource" && "text" in p.resource)
            return p.resource.text;
          throw new acp.RequestError(
            -32000,
            "Only text and embedded text resources are supported",
          );
        })
        .join("\n");
      if (!content.trim()) throw new acp.RequestError(-32000, "Empty prompt");
      const ctl = new AbortController();
      active.set(sessionId, ctl);
      const signal = AbortSignal.any([
        ctl.signal,
        AbortSignal.timeout(30 * 60 * 1000),
      ]);
      try {
        const sent = await api.send(remote, content, signal);
        let idle = 0,
          reported = false;
        for (let i = 0; ; i++) {
          await sleep(Math.min(1000 + i * 500, 5000), undefined, { signal });
          const pending = await api.pending(remote, signal);
          if (
            pending.task_id === sent.task_id ||
            pending.queued_tasks?.some((t) => t.task_id === sent.task_id)
          ) {
            if (!reported && i >= 2 && pending.status === "queued") {
              reported = true;
              await conn.client.notify("session/update", {
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: {
                    type: "text",
                    text: "[Multica] Queued. Check runtime availability in Multica. Stopping locally will not cancel the remote run.\n\n",
                  },
                },
              });
            }
            continue;
          }
          const history = await api.history(remote, signal);
          cache(sessionId, history);
          const replies = history.filter(
            (m) => m.role === "assistant" && m.task_id === sent.task_id,
          );
          if (!replies.length) {
            if (++idle < 4) continue;
            throw new acp.RequestError(
              -32000,
              "No matching reply. Check this chat in Multica before retrying.",
            );
          }
          for (const m of replies) {
            if (m.failure_reason)
              throw new acp.RequestError(
                -32000,
                "Remote task failed. Check Multica.",
              );
            await emit(sessionId, m);
          }
          return { stopReason: "end_turn" };
        }
      } catch (e) {
        if (ctl.signal.aborted) return { stopReason: "cancelled" };
        if (signal.aborted)
          throw new acp.RequestError(
            -32000,
            "Timed out. Check Multica before retrying.",
          );
        throw e;
      } finally {
        active.delete(sessionId);
      }
    });
  const conn = app.connect(stream);
  await conn.closed;
  for (const ctl of active.values()) ctl.abort();
  db.close();
}
main().catch((e) => {
  console.error(
    e instanceof SyntaxError
      ? "Invalid JSON configuration or response"
      : e.message,
  );
  process.exitCode = 1;
});
