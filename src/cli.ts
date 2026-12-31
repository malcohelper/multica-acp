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
  snapshots,
  parsePaths,
  previewMany,
  commitPatches,
  fail,
  type Snapshot,
  type PatchSet,
} from "./workspace.js";
import { z } from "zod";
import {
  usage,
  chunks,
  issue,
  report,
  API,
  config,
  MulticaError,
  home,
  type Agent,
  type Message,
} from "./api.js";
import { RealtimeClient } from "./realtime.js";
import { unwrapClientPrompt, unwrapDelegateCommand } from "./prompt.js";

import { sessionMemory } from "./memory.js";

import { handoffs, parseHandoff } from "./handoff.js";
import { cards, chatSync, fileViewer, type Attachment } from "./chat.js";
import { issueMode } from "./issue-mode.js";
import { commandsForMode, normalizeCommand } from "./commands.js";
import {
  MODEL_CONFIG_ID,
  buildModelConfigOptions,
  parseCliArgs,
  pickDefaultAgent,
  resolveInitialAgent,
  resolveWorkspaceId,
  sortAgents,
} from "./models.js";
const VERSION = "0.8.0";
const HELP_COMMANDS =
  "Slash commands (/mc:<cmd>, /mc <cmd>, or mc: <cmd>):\n/mc:issue KEY · /mc:resume · /mc:steer TEXT · /mc:cancel · /mc:chat · /mc:status · /mc:sync [all] · /mc:files · /mc:download ID · /mc:handoff [status|preview|compact|on|off] · /mc:memory [on|off] · /mc:forget · /mc:usage · /mc:context [add|rm|clear PATH...] · /mc:file [PATH...] (instruction on next line) · /mc:review · /mc:apply · /mc:link KEY · /mc:runs · /mc:post TASK · /mc:unlink";

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  const { command } = parsed;
  if (command === "--version") {
    console.log(VERSION);
    return;
  }
  if (["--help", "-h", "help"].includes(command)) {
    console.log(
      "multica-acp workspaces | agents [--workspace ID_OR_SLUG] | setup [--workspace ID_OR_SLUG] [--agent ID_OR_NAME] | doctor [--workspace ID_OR_SLUG] | serve [--workspace ID_OR_SLUG] [--agent ID_OR_NAME]\nUses Multica CLI credentials. One workspace = one ACP provider; every visible agent appears as a selectable model (pass --agent to pin one agent). Chat is the default. Use /mc:issue KEY for visible issue comments.",
    );
    return;
  }
  if (command === "workspaces") {
    const api = new API(config({ requireWorkspace: false }));
    for (const w of await api.workspaces())
      console.log(w.id, JSON.stringify(w.slug ?? ""), JSON.stringify(w.name));
    return;
  }
  let workspaceId = parsed.workspace;
  if (workspaceId) {
    const bootstrap = new API(config({ requireWorkspace: false }));
    workspaceId = (await resolveWorkspaceId(bootstrap, workspaceId)).id;
  }
  const api = new API(config({ workspace: workspaceId }));
  const scope = JSON.stringify([api.c.server, api.c.workspace]);
  const file = join(home, "agent.json");
  if (command !== "serve") {
    const agents = sortAgents(await api.agents());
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
    let choice = parsed.agent;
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
  const initialAgents = sortAgents(await api.agents());
  let pinnedAgent: Agent | null = null;
  let defaultAgent: Agent;
  if (parsed.agent) {
    const matches = initialAgents.filter(
      (a) => a.id === parsed.agent || a.name === parsed.agent,
    );
    if (matches.length !== 1)
      throw new acp.RequestError(
        -32000,
        "Agent unavailable or ambiguous. Run multica-acp agents",
      );
    pinnedAgent = matches[0];
    defaultAgent = pinnedAgent;
  } else {
    if (!initialAgents.length)
      throw new acp.RequestError(
        -32000,
        "No visible agents in this workspace. Run multica-acp agents",
      );
    const preferred =
      process.env.MULTICA_ACP_AGENT ||
      (saved.scope === scope && typeof saved.agent === "string" && saved.agent);
    defaultAgent = pickDefaultAgent(initialAgents, preferred);
  }
  let catalog = initialAgents;
  let catalogAt = Date.now();
  async function refreshCatalog(force = false): Promise<Agent[]> {
    if (!force && Date.now() - catalogAt < 15_000) return catalog;
    try {
      const fresh = sortAgents(await api.agents());
      if (fresh.length) {
        catalog = fresh;
        catalogAt = Date.now();
      }
    } catch {
      // Keep last known catalog on transient refresh failure.
    }
    return catalog;
  }
  function selectableAgents(): Agent[] {
    if (!pinnedAgent) return catalog;
    const latest = catalog.find((a) => a.id === pinnedAgent.id);
    return [latest ?? pinnedAgent];
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import("node:sqlite");
  process.umask(0o077);
  const db = new DatabaseSync(join(home, "sessions.sqlite"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, scope TEXT, agent TEXT, cwd TEXT, remote TEXT)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS session_remotes(session TEXT, agent TEXT, remote TEXT NOT NULL, PRIMARY KEY(session, agent))",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS tracking(session TEXT PRIMARY KEY, issue TEXT, task TEXT)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS context_files(session TEXT, path TEXT, PRIMARY KEY(session, path))",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS transcript (session TEXT, id TEXT, role TEXT, content TEXT, PRIMARY KEY(session,id))",
  );

  const sync = chatSync(db);
  const viewer = fileViewer(db, api);
  const memory = sessionMemory(db);
  const transfer = handoffs(db);
  const patches = new Map<string, PatchSet>();
  const loaded = new Map<string, string>();
  const sessionAgents = new Map<string, Agent>();
  const active = new Map<string, AbortController>();
  const realtime = new RealtimeClient(api.c);

  function sessionAgent(sessionId: string): Agent {
    const selected = sessionAgents.get(sessionId);
    if (!selected)
      throw new acp.RequestError(-32000, "Session missing or busy");
    return catalog.find((a) => a.id === selected.id) ?? selected;
  }

  function pinnedPaths(sessionId: string): string[] {
    return (
      db
        .prepare("SELECT path FROM context_files WHERE session=? ORDER BY path")
        .all(sessionId) as Array<{ path: string }>
    ).map((r) => r.path);
  }
  function cache(session: string, history: Message[]) {
    if (process.env.MULTICA_ACP_CACHE !== "1" || memory.read(session).forgotten)
      return;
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
  async function ensureRemote(sessionId: string): Promise<string> {
    const existing = loaded.get(sessionId);
    if (existing) return existing;
    const current = sessionAgent(sessionId);
    const fresh = (await api.create(current.id)).id;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE sessions SET agent=?, remote=? WHERE id=?").run(
        current.id,
        fresh,
        sessionId,
      );
      db.prepare(
        "INSERT OR REPLACE INTO session_remotes(session, agent, remote) VALUES(?,?,?)",
      ).run(sessionId, current.id, fresh);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    loaded.set(sessionId, fresh);
    return fresh;
  }
  async function recreateRemote(sessionId: string): Promise<string> {
    const current = sessionAgent(sessionId);
    const fresh = (await api.create(current.id)).id;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE sessions SET agent=?, remote=? WHERE id=?").run(
        current.id,
        fresh,
        sessionId,
      );
      db.prepare(
        "INSERT OR REPLACE INTO session_remotes(session, agent, remote) VALUES(?,?,?)",
      ).run(sessionId, current.id, fresh);
      db.prepare("UPDATE tracking SET task=NULL WHERE session=?").run(
        sessionId,
      );
      memory.prepareRecovery(sessionId);
      transfer.resetRemote(sessionId);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    loaded.set(sessionId, fresh);
    return fresh;
  }
  const DELETED_NOTICE =
    "[Multica] Previous remote chat was deleted (404). Started a new chat session — prior remote history is no longer available.\n\n";
  function deletionNotice(session: string) {
    return memory.prefix(session)
      ? "[Multica] Previous remote chat was deleted (404). Recent local turns will accompany the next message.\n\n"
      : DELETED_NOTICE;
  }
  const issues = issueMode(db, api, (sid) => sessionAgent(sid), realtime);
  function switchSessionAgent(sessionId: string, nextAgent: Agent) {
    if (!loaded.has(sessionId) || active.has(sessionId))
      throw new acp.RequestError(-32000, "Session missing or busy");
    const prev = sessionAgent(sessionId);
    if (prev.id === nextAgent.id) {
      sessionAgents.set(sessionId, nextAgent);
      return;
    }
    if (issues.read(sessionId))
      throw new acp.RequestError(
        -32000,
        "Exit Issue Mode (/mc:chat) before switching agents",
      );
    const prevRemote = loaded.get(sessionId) ?? "";
    const existing = db
      .prepare("SELECT remote FROM session_remotes WHERE session=? AND agent=?")
      .get(sessionId, nextAgent.id) as { remote?: string } | undefined;
    const nextRemote = String(existing?.remote ?? "");
    db.exec("BEGIN IMMEDIATE");
    try {
      if (prevRemote) {
        db.prepare(
          "INSERT OR REPLACE INTO session_remotes(session, agent, remote) VALUES(?,?,?)",
        ).run(sessionId, prev.id, prevRemote);
      }
      db.prepare("UPDATE sessions SET agent=?, remote=? WHERE id=?").run(
        nextAgent.id,
        nextRemote,
        sessionId,
      );
      db.prepare("UPDATE tracking SET task=NULL WHERE session=?").run(
        sessionId,
      );
      transfer.resetRemote(sessionId);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    patches.delete(sessionId);
    sessionAgents.set(sessionId, nextAgent);
    loaded.set(sessionId, nextRemote);
  }
  async function advertiseCommands(sessionId: string) {
    if (!loaded.has(sessionId)) return;
    await conn.client.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: commandsForMode(Boolean(issues.read(sessionId))),
      },
    });
  }
  function scheduleCommands(sessionId: string) {
    setImmediate(() => {
      void advertiseCommands(sessionId).catch(() => {});
    });
  }
  async function restore(
    sessionId: string,
    cwd: string,
    replay: boolean,
    initialConfigOptions?: readonly acp.InitialSessionConfigOption[],
  ) {
    const row = (
      pinnedAgent
        ? db
            .prepare(
              "SELECT agent, remote FROM sessions WHERE id=? AND scope=? AND agent=? AND cwd=?",
            )
            .get(sessionId, scope, pinnedAgent.id, cwd)
        : db
            .prepare(
              "SELECT agent, remote FROM sessions WHERE id=? AND scope=? AND cwd=?",
            )
            .get(sessionId, scope, cwd)
    ) as { agent?: string; remote?: string } | undefined;
    if (!row)
      throw new acp.RequestError(
        -32000,
        "Unknown session for this workspace, directory or agent",
      );
    const storedAgentId = String(row.agent ?? "");
    let agents = selectableAgents();
    let activeAgent = agents.find((a) => a.id === storedAgentId);
    if (!activeAgent) {
      await refreshCatalog(true);
      agents = selectableAgents();
      activeAgent = agents.find((a) => a.id === storedAgentId);
    }
    if (!activeAgent)
      throw new acp.RequestError(
        -32000,
        "Agent unavailable for this session. Run multica-acp agents",
      );
    let remote = String(row.remote ?? "");
    sessionAgents.set(sessionId, activeAgent);
    loaded.set(sessionId, remote);
    if (initialConfigOptions?.length) {
      const target = resolveInitialAgent(
        agents,
        activeAgent,
        initialConfigOptions,
      );
      if (target.id !== activeAgent.id && !issues.read(sessionId)) {
        switchSessionAgent(sessionId, target);
        activeAgent = sessionAgent(sessionId);
        remote = loaded.get(sessionId) ?? "";
      }
    }
    if (issues.read(sessionId) || !remote) {
      if (replay) await advertiseCommands(sessionId);
      else scheduleCommands(sessionId);
      return { configOptions: buildModelConfigOptions(agents, activeAgent) };
    }
    try {
      const history = await api.history(remote);
      cache(sessionId, history);
      // T3 can discard load-time replay. Only advance delivery IDs on a visible turn.
      if (replay)
        for (const m of history) {
          await emit(sessionId, { ...m, content: viewer.replay(sessionId, m) });
        }
      loaded.set(sessionId, remote);
    } catch (e) {
      if (!(e instanceof MulticaError) || e.status !== 404) throw e;
      await recreateRemote(sessionId);
      if (replay)
        await emit(sessionId, {
          id: "local",
          role: "assistant",
          content: deletionNotice(sessionId).trim(),
        });
    }
    if (replay) await advertiseCommands(sessionId);
    else scheduleCommands(sessionId);
    return { configOptions: buildModelConfigOptions(agents, activeAgent) };
  }
  app
    .onRequest("initialize", async () => {
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { embeddedContext: true },
          sessionCapabilities: { resume: {}, options: {} },
        },
        authMethods: [],
      };
    })
    .onRequest("session/options", async ({ params: { cwd, sessionId } }) => {
      await refreshCatalog(false);
      const agents = selectableAgents();
      let selected = defaultAgent;
      if (sessionId) {
        const row = (
          pinnedAgent
            ? db
                .prepare(
                  "SELECT agent FROM sessions WHERE id=? AND scope=? AND agent=? AND cwd=?",
                )
                .get(sessionId, scope, pinnedAgent.id, cwd)
            : db
                .prepare(
                  "SELECT agent FROM sessions WHERE id=? AND scope=? AND cwd=?",
                )
                .get(sessionId, scope, cwd)
        ) as { agent?: string } | undefined;
        if (!row) {
          throw acp.RequestError.resourceNotFound(sessionId);
        }
        const stored = agents.find((a) => a.id === String(row.agent ?? ""));
        if (stored) selected = stored;
      }
      return { configOptions: buildModelConfigOptions(agents, selected) };
    })
    .onRequest(
      "session/new",
      async ({ params: { cwd, configOptions: requested } }) => {
        // Create the remote Multica chat lazily on the first real message so
        // client health probes that open and close empty sessions do not pollute
        // the user's Multica chat list.
        await refreshCatalog(false);
        const agents = selectableAgents();
        const activeAgent = resolveInitialAgent(
          agents,
          defaultAgent,
          requested,
        );
        const sessionId = randomUUID();
        db.prepare("INSERT INTO sessions VALUES(?,?,?,?,?)").run(
          sessionId,
          scope,
          activeAgent.id,
          cwd,
          "",
        );
        sessionAgents.set(sessionId, activeAgent);
        loaded.set(sessionId, "");
        scheduleCommands(sessionId);
        return {
          sessionId,
          configOptions: buildModelConfigOptions(agents, activeAgent),
        };
      },
    )
    .onRequest(
      "session/load",
      async ({ params: { sessionId, cwd, configOptions: requested } }) => {
        return restore(sessionId, cwd, true, requested);
      },
    )
    .onRequest(
      "session/resume",
      async ({ params: { sessionId, cwd, configOptions: requested } }) =>
        restore(sessionId, cwd, false, requested),
    )
    .onRequest(
      "session/set_config_option",
      async ({ params: { sessionId, configId, value } }) => {
        if (!loaded.has(sessionId) || active.has(sessionId))
          throw new acp.RequestError(-32000, "Session missing or busy");
        if (configId !== MODEL_CONFIG_ID || typeof value !== "string")
          throw acp.RequestError.invalidParams(
            `Unsupported config option: ${configId}`,
          );
        let agents = selectableAgents();
        let target = agents.find((a) => a.id === value);
        if (!target) {
          await refreshCatalog(true);
          agents = selectableAgents();
          target = agents.find((a) => a.id === value);
        }
        if (!target)
          throw acp.RequestError.invalidParams(`Unknown agent: ${value}`);
        switchSessionAgent(sessionId, target);
        return {
          configOptions: buildModelConfigOptions(
            agents,
            sessionAgent(sessionId),
          ),
        };
      },
    )
    .onRequest(
      "session/set_model",
      z.object({ sessionId: z.string(), modelId: z.string() }),
      async ({ params: { sessionId, modelId } }) => {
        if (!loaded.has(sessionId) || active.has(sessionId))
          throw new acp.RequestError(-32000, "Session missing or busy");
        let agents = selectableAgents();
        let target = agents.find((a) => a.id === modelId);
        if (!target) {
          await refreshCatalog(true);
          agents = selectableAgents();
          target = agents.find((a) => a.id === modelId);
        }
        if (!target)
          throw acp.RequestError.invalidParams(`Unknown agent: ${modelId}`);
        switchSessionAgent(sessionId, target);
        return {};
      },
    )
    .onNotification("session/cancel", ({ params: { sessionId } }) => {
      active.get(sessionId)?.abort();
    })
    .onRequest("session/prompt", async ({ params: { sessionId, prompt } }) => {
      if (!loaded.has(sessionId) || active.has(sessionId))
        throw new acp.RequestError(-32000, "Session missing or busy");
      const agent = sessionAgent(sessionId);
      const remote = loaded.get(sessionId)!;
      const raw = prompt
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
      let content = unwrapClientPrompt(raw);
      const standalone =
        prompt.every((p) => p.type === "text") &&
        (prompt.length === 1 ||
          content !== raw ||
          unwrapDelegateCommand(content) !== content);
      const incoming = parseHandoff(content);
      if (incoming === null || (incoming && !standalone))
        throw new acp.RequestError(
          -32000,
          "Ambiguous T3 handoff. Send the current request separately without attachments.",
        );
      if (incoming) {
        content = incoming.request;
        if (
          !issues.read(sessionId) &&
          !/^(?:(?:mc:|\/mc) +|\/mc:)issue(?:\s|$)/.test(content)
        )
          transfer.stage(sessionId, incoming);
      }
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
        const think = async (text: string) => {
          if (!text) return;
          await conn.client.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text },
            },
          });
        };
        const toolCall = async (call: acp.ToolCall) => {
          await conn.client.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              ...call,
            },
          });
        };
        const toolUpdate = async (update: acp.ToolCallUpdate) => {
          await conn.client.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              ...update,
            },
          });
        };
        if (
          incoming &&
          !incoming.entries.length &&
          !/(?:(?:mc:|\/mc) +|\/mc:)handoff(?:\s|$)/.test(incoming.request)
        )
          await emit(sessionId, {
            id: "local",
            role: "assistant",
            content:
              "[Multica] No eligible T3 history. Only completed chat and plan entries can transfer.\n\n",
          });
        const done = async (text: string) => {
          await say(text);
          return { stopReason: "end_turn" as const };
        };
        const allow = async (
          title: string,
          detail: string,
          patchSet?: PatchSet,
        ) => {
          const toolContent: acp.ToolCallContent[] = patchSet
            ? patchSet.edits.map((edit) => ({
                type: "diff",
                path: edit.file.path,
                oldText: edit.file.body,
                newText: edit.next,
              }))
            : [
                {
                  type: "content",
                  content: { type: "text", text: detail },
                },
              ];
          const result = await conn.client.request(
            "session/request_permission",
            {
              sessionId,
              toolCall: {
                toolCallId: randomUUID(),
                title,
                kind: patchSet ? "edit" : "other",
                content: toolContent,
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
        let sharedFiles: Snapshot[] = [];
        content = normalizeCommand(unwrapDelegateCommand(content));
        const wasIssueMode = Boolean(issues.read(sessionId));
        const issueReply = await issues.handle({
          download: (file) =>
            viewer.view(sessionId, file, signal, allow, false),
          previewImage: (file) => viewer.viewImage(sessionId, file, signal),
          cachedFile: (file) => viewer.cached(sessionId, file),
          session: sessionId,
          content,
          plain:
            standalone &&
            prompt.every((p) => p.type === "text") &&
            (!incoming || /^\/mc issue /.test(content)),
          signal,
          say,
          think,
          toolCall,
          toolUpdate,
          allow,
        });
        if (Boolean(issues.read(sessionId)) !== wasIssueMode) {
          await advertiseCommands(sessionId).catch(() => {});
        }
        if (issueReply !== null) {
          if (issueReply) await say(issueReply);
          return { stopReason: "end_turn" as const };
        }
        let slots = 4;
        const show = async (files: Attachment[]) => {
          const rendered: string[] = [];
          for (const file of files) {
            if (slots-- <= 0) {
              rendered.push(cards([file]));
              continue;
            }
            try {
              rendered.push(
                await viewer.view(sessionId, file, signal, allow, true),
              );
            } catch {
              signal.throwIfAborted();
              rendered.push(cards([file]));
            }
          }
          return rendered.join("\n\n");
        };
        const pull = async (all = false) => {
          if (!remote) return false;
          const history = await api.history(remote, signal);
          await sync.pull(
            sessionId,
            remote,
            history,
            String(state.task ?? ""),
            all,
            say,
            show,
          );
          return true;
        };
        if (
          remote &&
          (!/^\/mc(?:\s|$)/.test(content) || content.trim() === "/mc status")
        ) {
          try {
            await pull();
          } catch (e) {
            if (signal.aborted) signal.throwIfAborted();
            if (!(e instanceof MulticaError && e.status === 404))
              await say(
                "[Multica] History unavailable. Retry with mc: sync.\n\n",
              );
          }
        }
        if (/^\/mc(?:\s|$)/.test(content)) {
          if (!standalone) fail("Use a standalone text command");
          const [rawLine, ...lines] = content.trim().split("\n");
          const line = rawLine.trim();
          const [, cmd, arg = ""] =
            line.match(/^\/mc(?: +([a-z]+)(?: +(.+))?)?$/) ?? [];
          if (cmd === "sync") {
            if (lines.length || !["", "all"].includes(arg))
              return done("Use mc: sync [all]");
            if (!(await pull(arg === "all")))
              return done("No remote chat yet. Send a message first.");
            return done("Multica chat synced.");
          }
          if (cmd === "files" || cmd === "download") {
            if (lines.length || (cmd === "files" ? arg : !arg))
              return done("Use mc: files or mc: download ID");
            if (!remote)
              return done("No remote chat yet. Send a message first.");
            const files = (await api.history(remote, signal)).flatMap(
              (m) => m.attachments ?? [],
            );
            if (cmd === "files")
              return done(
                (await show(files.reverse())) || "No attachments in this chat.",
              );
            const file = files.find((f) => f.id === arg);
            if (!file)
              fail("Attachment not found in this chat. Use mc: files.");
            return done(
              await viewer.view(sessionId, file, signal, allow, false),
            );
          }
          if (cmd === "handoff") {
            if (
              lines.length ||
              !["", "status", "preview", "compact", "on", "off"].includes(arg)
            )
              return done("Use mc: handoff [status|preview|compact|on|off]");
            if (arg === "compact" || arg === "on" || arg === "off")
              transfer.mode(sessionId, arg);
            const preview = transfer.preview(sessionId);
            return done(
              transfer.status(sessionId) +
                (arg === "preview"
                  ? "\n\n" + (preview || "No pending history.")
                  : ""),
            );
          }
          if (cmd === "memory" || cmd === "forget") {
            if (
              lines.length ||
              (cmd === "forget" ? arg : !["", "on", "off"].includes(arg))
            )
              return done("Use mc: memory [on|off] or mc: forget");
            if (cmd === "forget") {
              memory.clear(sessionId, true);
              transfer.mode(sessionId, "off");
              return done(
                "Local memory and transcript cleared. Handoff cleared and disabled. Memory and transcript caching disabled for this session. T3 and Multica history unchanged.",
              );
            }
            if (arg === "on") memory.enable(sessionId);
            if (arg === "off") memory.clear(sessionId, false);
            return done(
              memory.status(sessionId) +
                (arg === "on"
                  ? " · Future text turns saved locally in plaintext and resent after a chat 404."
                  : ""),
            );
          }
          if (cmd === "status") {
            const pinned = pinnedPaths(sessionId);
            const streamMode =
              realtime.status() === "connected" ? "ws" : "poll";
            return done(
              [
                agent.name,
                (await api.agents()).find((a) => a.id === agent.id)
                  ?.runtime_availability ?? "unknown",
                "stream " + streamMode,
                memory.status(sessionId),
                transfer.status(sessionId),
                "context " + pinned.length + " files",
                "issue " + (state.issue ?? "none"),
                "last chat run " + (state.task ?? "none"),
              ].join(" · "),
            );
          }
          if (cmd === "usage")
            return done(
              state.task
                ? (await usage(api, String(state.task), signal)) ||
                    "No reported usage"
                : "No chat run",
            );
          if (cmd === "context") {
            const parts = arg.trim().split(/\s+/).filter(Boolean);
            const sub = parts[0];
            if (!sub || sub === "list") {
              const pinned = pinnedPaths(sessionId);
              if (!pinned.length)
                return done(
                  "No pinned context files. Use /mc context add PATH [PATH...]",
                );
              const rows = pinned.map((p) => {
                try {
                  const s = snapshot(cwd, p);
                  return `${p} · ${s.bytes} B`;
                } catch {
                  return `${p} · unavailable`;
                }
              });
              return done(
                rows.join("\n") +
                  "\n\nPinned files stay local until you run /mc file.",
              );
            }
            if (sub === "clear") {
              db.prepare("DELETE FROM context_files WHERE session=?").run(
                sessionId,
              );
              return done("Cleared pinned context files.");
            }
            if (sub === "add" || sub === "rm") {
              const rest = arg.trim().slice(sub.length).trim();
              const targets = parsePaths(rest);
              if (!targets.length)
                fail(`Usage: /mc context ${sub} PATH [PATH...]`);
              if (sub === "rm") {
                const del = db.prepare(
                  "DELETE FROM context_files WHERE session=? AND path=?",
                );
                for (const p of targets) del.run(sessionId, p);
                const left = pinnedPaths(sessionId);
                return done(
                  "Context files: " + (left.length ? left.join(", ") : "none"),
                );
              }
              const merged = [
                ...new Set([...pinnedPaths(sessionId), ...targets]),
              ];
              let checked: Snapshot[];
              try {
                checked = snapshots(cwd, merged);
              } catch (e) {
                if (e instanceof acp.RequestError) throw e;
                fail("Select existing UTF-8 files in the workspace");
              }
              const put = db.prepare(
                "INSERT OR IGNORE INTO context_files(session, path) VALUES(?,?)",
              );
              for (const f of checked) put.run(sessionId, f.name);
              const total = checked.reduce((sum, f) => sum + f.bytes, 0);
              return done(
                `Pinned ${checked.length} file(s) (${total} B): ${checked.map((f) => f.name).join(", ")}.\nRun /mc file to share with approval.`,
              );
            }
            fail(
              "Usage: /mc context [list | add PATH... | rm PATH... | clear]",
            );
          }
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
            const patchSet = patches.get(sessionId);
            if (!patchSet) fail("No pending patch from /mc file");
            if (cmd === "review")
              return done("```diff\n" + patchSet.diff + "```");
            const names = patchSet.edits.map((e) => e.file.name).join(", ");
            await allow("Apply " + names, patchSet.diff, patchSet);
            commitPatches(patchSet);
            patches.delete(sessionId);
            return done("Applied " + names);
          }
          if (cmd !== "file") return done(HELP_COMMANDS);
          const targets = arg.trim() ? parsePaths(arg) : pinnedPaths(sessionId);
          if (!targets.length)
            fail("Specify file path(s) or pin files with /mc context add PATH");
          try {
            sharedFiles = snapshots(cwd, targets);
          } catch (e) {
            if (e instanceof acp.RequestError) throw e;
            fail("Select existing UTF-8 files in the workspace");
          }
          const detail = sharedFiles
            .map((f) => `=== ${f.name} (${f.bytes} B) ===\n${f.body}`)
            .join("\n\n");
          const label =
            sharedFiles.length === 1
              ? sharedFiles[0].name
              : `${sharedFiles.length} files (${sharedFiles.map((f) => f.name).join(", ")})`;
          await allow("Share " + label + " with " + agent.name, detail);
          const fileRules =
            sharedFiles.length === 1
              ? "For edits return one fenced diff with unified headers --- a/" +
                sharedFiles[0].name +
                " and +++ b/" +
                sharedFiles[0].name +
                "."
              : "For edits return fenced unified diff block(s) with exact headers --- a/<path> and +++ b/<path> matching only the shared files: " +
                sharedFiles.map((f) => f.name).join(", ") +
                ".";
          content = [
            lines.join("\n") ||
              (sharedFiles.length === 1
                ? "Review this file."
                : "Review these files."),
            fileRules,
            detail,
          ].join("\n\n");
        }
        const historyPrefix = transfer.preview(sessionId);
        if (historyPrefix)
          await allow(
            "Share filtered T3 history with " +
              agent.name +
              " (" +
              Buffer.byteLength(historyPrefix) +
              " bytes)",
            historyPrefix,
          );
        patches.delete(sessionId);
        // Connect WS before sending so fast runs do not miss early events.
        // Failures fall back silently to polling.
        await realtime.ensureConnected(1500);
        let activeRemote = await ensureRemote(sessionId);
        const send = async () => {
          const prefix = memory.prefix(sessionId);
          const result = await api.send(
            activeRemote,
            prefix + historyPrefix + content,
            signal,
          );
          if (historyPrefix) transfer.delivered(sessionId, historyPrefix);
          if (prefix) {
            memory.delivered(sessionId);
            await say(
              "[Multica] Restored recent local conversation context.\n\n",
            );
          }
          return result;
        };
        let sent: { task_id: string; message_id: string };
        try {
          sent = await send();
        } catch (e) {
          if (!(e instanceof MulticaError) || e.status !== 404) throw e;
          activeRemote = await recreateRemote(sessionId);
          await say(deletionNotice(sessionId));
          sent = await send();
        }
        db.prepare("UPDATE tracking SET task=? WHERE session=?").run(
          sent.task_id,
          sessionId,
        );
        let seq = -1,
          live = "",
          streamOK = true,
          pendingWake = false,
          emitChain = Promise.resolve(),
          wakeNow: (() => void) | undefined;

        const notifyWake = () => {
          pendingWake = true;
          const fn = wakeNow;
          wakeNow = undefined;
          fn?.();
        };
        const unwatch = realtime.watch(sent.task_id, {
          sessionId: activeRemote,
          onText(chunkSeq, text) {
            if (chunkSeq <= seq) return;
            seq = chunkSeq;
            live += text;
            emitChain = emitChain.then(() => say(text)).catch(() => {});
          },
          onSignal() {
            notifyWake();
          },
        });
        const waitOrWake = async (ms: number) => {
          if (signal.aborted) signal.throwIfAborted();
          if (pendingWake) {
            pendingWake = false;
            return;
          }
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              cleanup();
              reject(signal.reason);
            };
            const timer = setTimeout(() => {
              cleanup();
              resolve();
            }, ms);
            const cleanup = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", onAbort);
              if (wakeNow === doneWait) wakeNow = undefined;
            };
            const doneWait = () => {
              pendingWake = false;
              cleanup();
              resolve();
            };
            wakeNow = doneWait;
            signal.addEventListener("abort", onAbort, { once: true });
          });
        };

        try {
          let idle = 0,
            reported = false;
          for (let i = 0; ; i++) {
            const wsConnected = realtime.status() === "connected";
            const delay = wsConnected ? 10_000 : Math.min(1000 + i * 500, 5000);
            if (i > 0 || !wsConnected) {
              await waitOrWake(delay);
            } else {
              // On WS, give the task a quick beat to either push events or settle.
              await waitOrWake(150);
            }
            const pending = await api.pending(activeRemote, signal);
            if (
              pending.task_id === sent.task_id ||
              pending.queued_tasks?.some((t) => t.task_id === sent.task_id)
            ) {
              if (
                !wsConnected &&
                streamOK &&
                pending.task_id === sent.task_id &&
                pending.status !== "queued"
              ) {
                const events = await chunks(
                  api,
                  sent.task_id,
                  seq,
                  signal,
                ).catch(() => {
                  streamOK = false;
                  return [];
                });
                for (const ev of events) {
                  if (ev.seq <= seq) continue;
                  seq = ev.seq;
                  if (ev.type === "text" && ev.content) {
                    live += ev.content;
                    emitChain = emitChain
                      .then(() => say(ev.content!))
                      .catch(() => {});
                  }
                }
              }
              if (!reported && i >= 2 && pending.status === "queued") {
                reported = true;
                emitChain = emitChain
                  .then(() =>
                    conn.client.notify("session/update", {
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: {
                          type: "text",
                          text: "[Multica] Queued. Check runtime availability in Multica. Stopping locally will not cancel the remote run.\n\n",
                        },
                      },
                    }),
                  )
                  .catch(() => {});
              }
              continue;
            }
            await emitChain;
            const history = await api.history(activeRemote, signal);
            cache(sessionId, history);
            const replies = history.filter(
              (m) => m.role === "assistant" && m.task_id === sent.task_id,
            );
            if (!replies.length) {
              if (++idle < 4) {
                await sleep(1000, undefined, { signal });
                continue;
              }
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
            if (!sharedFiles.length && standalone)
              memory.remember(sessionId, content, answer);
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
            const attachments = await show(
              replies.flatMap((m) => m.attachments ?? []),
            );
            if (attachments) await say("\n\n" + attachments);
            for (const m of history)
              if (m.id === sent.message_id || m.task_id === sent.task_id)
                sync.mark(sessionId, activeRemote, m);
            if (sharedFiles.length && answer.match(/^```(?:diff|patch)/m)) {
              try {
                const patchSet = previewMany(sharedFiles, answer);
                patches.set(sessionId, patchSet);
                await say(
                  `\n\nPrepared patch for ${patchSet.edits.length} file(s). Use /mc review or /mc apply.`,
                );
              } catch {
                await say("\n\nNo clean patch available for the shared files.");
              }
            }
            const tokens = await usage(api, sent.task_id, signal).catch(
              () => "",
            );
            if (tokens) await say("\n\n" + tokens);

            return { stopReason: "end_turn" };
          }
        } finally {
          unwatch();
          await emitChain;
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
  realtime.close();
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
