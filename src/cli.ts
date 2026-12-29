#!/usr/bin/env node
import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { createInterface } from "node:readline/promises";
import {
  snapshot,
  preview,
  commitPatch,
  fail,
  type Snapshot,
} from "./workspace.js";
import { z } from "zod";
import {
  usage,
  chunks,
  issue,
  report,
  API,
  home,
  type Message,
} from "./api.js";

async function main() {
  const [command = "serve", flag, value] = process.argv.slice(2);
  if (command === "--version") {
    console.log("0.5.0");
    return;
  }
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
  db.exec(
    "CREATE TABLE IF NOT EXISTS tracking(session TEXT PRIMARY KEY, issue TEXT, task TEXT)",
  );

  const patches = new Map<string, ReturnType<typeof preview>>();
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
      let content = prompt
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
        const say = async (text: string) =>
          emit(sessionId, { id: "local", role: "assistant", content: text });
        const done = async (text: string) => {
          await say(text);
          return { stopReason: "end_turn" as const };
        };
        const allow = async (
          title: string,
          detail: string,
          edit?: ReturnType<typeof preview>,
        ) => {
          const result = await conn.client.request(
            "session/request_permission",
            {
              sessionId,
              toolCall: {
                toolCallId: randomUUID(),
                title,
                kind: edit ? "edit" : "other",
                content: edit
                  ? [
                      {
                        type: "diff",
                        path: edit.file.path,
                        oldText: edit.file.body,
                        newText: edit.next,
                      },
                    ]
                  : [
                      {
                        type: "content",
                        content: { type: "text", text: detail },
                      },
                    ],
              },
              options: [
                { kind: "allow_once", optionId: "yes", name: "Allow once" },
                { kind: "reject_once", optionId: "no", name: "Reject" },
              ],
            },
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          );
          signal.throwIfAborted();
          if (
            result.outcome.outcome !== "selected" ||
            result.outcome.optionId !== "yes"
          )
            fail("Permission denied");
        };
        db.prepare("INSERT OR IGNORE INTO tracking(session) VALUES(?)").run(
          sessionId,
        );
        const state = db
          .prepare("SELECT * FROM tracking WHERE session=?")
          .get(sessionId)!;
        const cwd = String(
          db.prepare("SELECT cwd FROM sessions WHERE id=?").get(sessionId)!.cwd,
        );
        let file: Snapshot | undefined;
        content = content.replace(/^mc:(?=\s|$)/, "/mc");
        if (/^\/mc(?:\s|$)/.test(content)) {
          if (prompt.length !== 1 || prompt[0].type !== "text")
            fail("Use a standalone text command");
          const [line, ...lines] = content.trim().split("\n");
          const [, cmd, arg = ""] =
            line.match(/^\/mc(?: +([a-z]+)(?: +(.+))?)?$/) ?? [];
          if (cmd === "status")
            return done(
              agent.name +
                " · " +
                ((await api.agents()).find((a) => a.id === agent.id)
                  ?.runtime_availability ?? "unknown") +
                " · issue " +
                (state.issue ?? "none") +
                " · last chat run " +
                (state.task ?? "none"),
            );
          if (cmd === "usage")
            return done(
              state.task
                ? (await usage(api, String(state.task), signal)) ||
                    "No reported usage"
                : "No chat run",
            );
          if (cmd === "link") {
            const item = await issue(api, arg, signal);
            db.prepare("UPDATE tracking SET issue=? WHERE session=?").run(
              item.id,
              sessionId,
            );
            return done(
              "Linked " +
                item.identifier +
                " · " +
                item.title +
                ". Only /mc post sends to the issue.",
            );
          }
          if (cmd === "unlink") {
            db.prepare("UPDATE tracking SET issue=NULL WHERE session=?").run(
              sessionId,
            );
            return done("Unlinked");
          }
          if (cmd === "runs" || cmd === "post") {
            if (!state.issue) fail("Use /mc link KEY first");
            if (cmd === "runs")
              return done(await report(api, String(state.issue), signal));
            const item = await issue(api, String(state.issue), signal);
            const body = [arg, ...lines].join("\n").trim();
            if (!body) fail("Provide a task description");
            const comment =
              "[@Agent](mention://agent/" + agent.id + ") " + body;
            await allow(
              "Post to " + item.identifier + " and mention " + agent.name,
              comment,
            );
            await api.get(
              "issues/" + item.id + "/comments",
              z.unknown(),
              { content: comment },
              signal,
            );
            return done(
              "Posted to " +
                item.identifier +
                ". Check /mc runs for execution status.",
            );
          }
          if (cmd === "review" || cmd === "apply") {
            const patch = patches.get(sessionId);
            if (!patch) fail("No pending patch from /mc file");
            if (cmd === "review") return done("```diff\n" + patch.diff + "```");
            await allow("Apply " + patch.file.name, patch.diff, patch);
            commitPatch(patch);
            patches.delete(sessionId);
            return done("Applied " + patch.file.name);
          }
          if (cmd !== "file")
            return done(
              "/mc status · /mc usage · /mc file PATH (instruction on next line) · /mc review · /mc apply · /mc link KEY · /mc runs · /mc post TASK · /mc unlink",
            );
          try {
            file = snapshot(cwd, arg);
          } catch (e) {
            if (e instanceof acp.RequestError) throw e;
            fail("Select an existing UTF-8 file in the workspace");
          }
          await allow("Share " + arg + " with " + agent.name, file.body);
          content = [
            lines.join("\n") || "Review this file.",
            "For edits return one fenced diff with unified headers --- a/" +
              arg +
              " and +++ b/" +
              arg +
              ".",
            arg,
            file.body,
          ].join("\n");
        }
        patches.delete(sessionId);
        const sent = await api.send(remote, content, signal);
        db.prepare("UPDATE tracking SET task=? WHERE session=?").run(
          sent.task_id,
          sessionId,
        );
        let seq = -1,
          live = "",
          streamOK = true;

        let idle = 0,
          reported = false;
        for (let i = 0; ; i++) {
          await sleep(Math.min(1000 + i * 500, 5000), undefined, { signal });
          const pending = await api.pending(remote, signal);
          if (
            pending.task_id === sent.task_id ||
            pending.queued_tasks?.some((t) => t.task_id === sent.task_id)
          ) {
            if (
              streamOK &&
              pending.task_id === sent.task_id &&
              pending.status !== "queued"
            ) {
              const events = await chunks(api, sent.task_id, seq, signal).catch(
                () => {
                  streamOK = false;
                  return [];
                },
              );
              for (const ev of events) {
                if (ev.seq <= seq) continue;
                seq = ev.seq;
                if (ev.type === "text" && ev.content) {
                  live += ev.content;
                  await say(ev.content);
                }
              }
            }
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
          }
          const answer = replies.map((m) => m.content).join("\n\n");
          if (!live && streamOK) {
            const events = await chunks(api, sent.task_id, seq, signal).catch(
              () => [],
            );
            const texts = events
              .filter((e) => e.type === "text" && e.content)
              .map((e) => e.content!);
            if (texts.join("") === answer)
              for (const text of texts) {
                await say(text);
                live += text;
              }
          }
          if (answer.startsWith(live)) await say(answer.slice(live.length));
          else if (!live.endsWith(answer)) await say("\n\n" + answer);
          if (file && answer.match(/^```(?:diff|patch)/m)) {
            try {
              patches.set(sessionId, preview(file, answer));
              await say("\n\nUse /mc review or /mc apply.");
            } catch {
              await say("\n\nNo clean single-file patch available.");
            }
          }
          const tokens = await usage(api, sent.task_id, signal).catch(() => "");
          if (tokens) await say("\n\n" + tokens);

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
