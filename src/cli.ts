#!/usr/bin/env node
import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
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
  queueState,
  chunks,
  resumeChunks,
  type TaskChunk,
  issue,
  report,
  API,
  config,
  MulticaError,
  home,
  type Agent,
  type Message,
} from "./api.js";
import { cursorBatch, PrefixCache } from "./checkpoints.js";
import { ChatEvents, TaskTools } from "./task-events.js";
import { RealtimeClient } from "./realtime.js";
import { unwrapClientPrompt, unwrapDelegateCommand } from "./prompt.js";

import { sessionMemory } from "./memory.js";

import { handoffs, parseHandoff } from "./handoff.js";
import { cards, chatSync, fileViewer, type Attachment } from "./chat.js";
import { filterCommandOutput, formatToolCall, formatToolResult, issueMode } from "./issue-mode.js";
import { cell, metrics, table } from "./markdown.js";
import { commandsForMode, normalizeCommand } from "./commands.js";
import {
  VERSION,
  formatStaleVersionNotice,
  inspectAdapterVersion,
} from "./version.js";
import {
  extractAcpBlocks,
  extractT3TextAttachments,
  formatUploadSummary,
  validateUploadBatch,
} from "./attachments.js";
import {
  MODEL_CONFIG_ID,
  buildModelConfigOptions,
  parseCliArgs,
  pickDefaultAgent,
  resolveInitialAgent,
  resolveWorkspaceId,
  sortAgents,
} from "./models.js";
function commandHelp(issue: boolean) {
  return [
    issue ? "### Issue Mode commands" : "### Slash commands · Chat Mode", "",
    ...commandsForMode(issue).map(({ name, input, description }) =>
      "- `/" + name + (input?.hint ? " " + input.hint : "") + "` — " + description,
    ),
  ].join("\n");
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  const { command } = parsed;
  if (command === "--version") {
    console.log(VERSION);
    return;
  }
  if (["--help", "-h", "help"].includes(command)) {
    console.log(
      "multica-acp workspaces | agents [--workspace ID_OR_SLUG] | doctor [--workspace ID_OR_SLUG] | serve [--workspace ID_OR_SLUG] | mcp [--workspace ID_OR_SLUG] (stdio)\nUses Multica CLI credentials. One workspace = one ACP provider; every visible agent in that workspace appears as a selectable model. Chat is the default. Use /mc:issue KEY for visible issue comments.",
    );
    return;
  }
  if (command === "workspaces") {
    const api = new API(config({ requireWorkspace: false }));
    for (const w of await api.workspaces())
      console.log(w.id, JSON.stringify(w.slug ?? ""), JSON.stringify(w.name));
    return;
  }
  if (command === "mcp") {
    const { serveMcp } = await import("./mcp.js");
    return serveMcp(parsed.workspace);
  }
  let workspaceId = parsed.workspace;
  if (workspaceId) {
    const bootstrap = new API(config({ requireWorkspace: false }));
    workspaceId = (await resolveWorkspaceId(bootstrap, workspaceId)).id;
  }
  const api = new API(config({ workspace: workspaceId }));
  const scope = JSON.stringify([api.c.server, api.c.workspace]);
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
    return;
  }
  const initialAgents = sortAgents(await api.agents());
  if (!initialAgents.length)
    throw new acp.RequestError(
      -32000,
      "No visible agents in this workspace. Run multica-acp agents",
    );
  const defaultAgent = pickDefaultAgent(
    initialAgents,
    process.env.MULTICA_ACP_AGENT,
  );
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
    return catalog;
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
  db.exec("CREATE TABLE IF NOT EXISTS chat_pending(session TEXT, remote TEXT, task TEXT, cursor INTEGER DEFAULT -1, PRIMARY KEY(session, remote, task))");
  db.exec(
    "CREATE TABLE IF NOT EXISTS context_files(session TEXT, path TEXT, PRIMARY KEY(session, path))",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS transcript (session TEXT, id TEXT, role TEXT, content TEXT, PRIMARY KEY(session,id))",
  );

  const prefixes = new PrefixCache();
  const dropPending = db.prepare("DELETE FROM chat_pending WHERE session=? AND remote=? AND task=?");
  const saveCursor = db.prepare("UPDATE chat_pending SET cursor=max(cursor,?) WHERE session=? AND remote=? AND task=?");
  const sync = chatSync(db);
  const viewer = fileViewer(db, api);
  const memory = sessionMemory(db, (sid) => sessionAgent(sid).id);
  const transfer = handoffs(db);
  const patches = new Map<string, PatchSet>();
  const loaded = new Map<string, string>();
  const {SessionServers}=await import("./local.js");
  const sessionServers=new Map<string,InstanceType<typeof SessionServers>>();
  const sessionAgents = new Map<string, Agent>();
  const warnedVersions = new Map<string, string>();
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
    const put = db.prepare(`INSERT INTO transcript VALUES(?,?,?,?)
      ON CONFLICT(session,id) DO UPDATE SET role=excluded.role,content=excluded.content
      WHERE role IS NOT excluded.role OR content IS NOT excluded.content`);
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
  const issues = issueMode(db, api, (sid) => sessionAgent(sid), realtime,
    prefixes, sid => memory.read(sid).enabled);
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
    const row = db
      .prepare(
        "SELECT agent, remote FROM sessions WHERE id=? AND scope=? AND cwd=?",
      )
      .get(sessionId, scope, cwd) as
      | { agent?: string; remote?: string }
      | undefined;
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
        await advertiseCommands(sessionId);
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
        agentInfo: {
          name: "multica-acp",
          title: "Multica ACP",
          version: VERSION,
        },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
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
        const row = db
          .prepare("SELECT agent FROM sessions WHERE id=? AND scope=? AND cwd=?")
          .get(sessionId, scope, cwd) as { agent?: string } | undefined;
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
      async ({ params: { cwd, mcpServers, configOptions: requested } }) => {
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
        sessionServers.set(sessionId,new SessionServers(mcpServers??[],cwd));
        scheduleCommands(sessionId);
        return {
          sessionId,
          configOptions: buildModelConfigOptions(agents, activeAgent),
        };
      },
    )
    .onRequest(
      "session/load",
      async ({ params: { sessionId, cwd, mcpServers, configOptions: requested } }) => {
        const result=await restore(sessionId, cwd, true, requested);
        sessionServers.set(sessionId,new SessionServers(mcpServers??[],cwd));
        return result;
      },
    )
    .onRequest(
      "session/resume",
      async ({ params: { sessionId, cwd, mcpServers, configOptions: requested } }) => {
        const result=await restore(sessionId, cwd, false, requested);
        sessionServers.set(sessionId,new SessionServers(mcpServers??[],cwd));
        return result;
      },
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
        await advertiseCommands(sessionId);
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
        await advertiseCommands(sessionId);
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
      const cwd = String(
        db.prepare("SELECT cwd FROM sessions WHERE id=?").get(sessionId)!.cwd,
      );
      const {
        rawText: raw,
        uploads: blockUploads,
        hasEmbeddedTextResource,
      } = extractAcpBlocks(prompt, cwd);
      let content = unwrapClientPrompt(raw);
      const standalone =
        !hasEmbeddedTextResource &&
        !blockUploads.length &&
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
      const extracted = extractT3TextAttachments(content, cwd, blockUploads);
      content = extracted.text;
      const uploads = extracted.uploads;
      validateUploadBatch(uploads);
      if (!content.trim() && !uploads.length)
        throw new acp.RequestError(-32000, "Empty prompt");
      if (!content.trim() && uploads.length)
        content = "Attached: " + uploads.map((u) => u.filename).join(", ");
      const ctl = new AbortController();
      active.set(sessionId, ctl);
      const signal = AbortSignal.any([
        ctl.signal,
        AbortSignal.timeout(30 * 60 * 1000),
      ]);
      let commandId: string | undefined;
      let commandFailed = false;
      let commandTitle = "";
      const banner = (failed: boolean) =>
        "```text\n" + (failed ? "❌ " : "✅ ") + commandTitle.padEnd(16) +
        (failed ? "Failed" : "Success") + "\n```\n\n";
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
          const detailed = /^\/mc(?::(?:status|usage|runs|history|files|context|handoff|review|memory|tasks|track|untrack|result))?$/.test(commandTitle);
          await say((commandFailed || detailed ? banner(commandFailed) : "") + text);
          return { stopReason: "end_turn" as const };
        };
        const usageError = async (text: string) => {
          commandFailed = true;
          return await done("> ⚠️ " + text);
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
        const uploadAttachments = async (label: string): Promise<string[]> => {
          if (!uploads.length) return [];
          await allow(
            `Upload ${uploads.length} attachment(s) to ${label}`,
            formatUploadSummary(uploads),
          );
          const ids: string[] = [];
          for (const u of uploads) {
            const uploaded = await api.upload(
              u.bytes,
              u.filename,
              u.mimeType,
              signal,
            );
            ids.push(uploaded.id);
          }
          return ids;
        };
        let sharedFiles: Snapshot[] = [];
        content = normalizeCommand(unwrapDelegateCommand(content));
        const wasIssueMode = Boolean(issues.read(sessionId));
        const versionStatus = inspectAdapterVersion();
        const trimmedCmd = content.trim();
        const isStatusCommand =
          trimmedCmd === "/mc status" ||
          (wasIssueMode && trimmedCmd === "/mc issue");
        if (versionStatus.outdated && versionStatus.installed) {
          if (isStatusCommand) {
            warnedVersions.set(sessionId, versionStatus.installed);
          } else if (warnedVersions.get(sessionId) !== versionStatus.installed) {
            warnedVersions.set(sessionId, versionStatus.installed);
            await say(formatStaleVersionNotice(versionStatus) + "\n\n");
          }
        }
        const command = content.trim().match(/^\/mc(?:[ \t]+([a-z]+))?(?=\s|$)/);
        if (command) {
          const name = command[1] ? "mc:" + command[1] : "mc";
          const known = commandsForMode(wasIssueMode).some(c => c.name === name);
          const title = known ? "/" + name : "/mc";
          commandTitle = title;
          commandId = randomUUID();
          await toolCall({
            toolCallId: commandId, kind: "execute", title,
            rawInput: { command: title }, status: "in_progress",
          });
          if (content.trim() === "/mc" || content.trim() === "/mc help") {
            if (!standalone || uploads.length) fail("Use a standalone text command");
            await advertiseCommands(sessionId);
            return await done(commandHelp(wasIssueMode));
          }
        }
        const issueReply = await issues.handle({
          download: (file) =>
            viewer.view(sessionId, file, signal, allow, false),
          previewImage: (file) => viewer.viewImage(sessionId, file, signal),
          cachedFile: (file) => viewer.cached(sessionId, file),
          uploadDigest: uploads.length ? JSON.stringify(uploads.map(u => [u.filename, u.mimeType, u.sha256])) : undefined,
          uploadAttachments: () => uploadAttachments(agent.name),
          session: sessionId,
          content,
          plain:
            !hasEmbeddedTextResource &&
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
          if (issueReply && commandId) return await done(issueReply);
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
        const pendingIds = () => db.prepare(
          "SELECT task FROM chat_pending WHERE session=? AND remote=?",
        ).all(sessionId, remote).map(row => String(row.task));
        const clearPending = (chat: string, task: string) => {
          dropPending.run(sessionId, chat, task);
        };
        const resumeCommand = content.trim() === "/mc resume";
        const continuation = /^(?:continue|tiếp tục)[.!]?$/iu.test(content.trim());
        const autoResume = continuation && standalone && !uploads.length && !incoming && !transfer.preview(sessionId);
        let resumeTask = "";
        if (resumeCommand && (!standalone || uploads.length)) fail("Use a standalone text command");
        if (resumeCommand || autoResume) {
          if (!remote && resumeCommand) return await done("No remote chat yet.");
          if (remote) {
            const pending = await api.pending(remote, signal);
            resumeTask = pending.task_id || pending.queued_tasks?.[0]?.task_id || "";
          }
        }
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
          const pending = new Set(pendingIds());
          for (const m of history) {
            if (!pending.size) break;
            if (m.role === "assistant" && m.task_id && pending.delete(m.task_id))
              clearPending(remote, m.task_id);
          }
          return true;
        };
        if (!resumeTask && (resumeCommand || (autoResume && pendingIds().length))) {
          await pull();
          return await done("No active run. Synced available replies.");
        }
        // Reuse the final snapshot for ordinary follow-ups. A pending run
        // still needs immediate reconciliation before posting a new message.
        const ordinary = !/^\/mc(?:\s|$)/.test(content);
        const deferSync = ordinary && remote && !resumeTask && !pendingIds().length &&
          (!state.task || sync.initialized(sessionId, remote));
        if (remote && !resumeTask && ((ordinary && !deferSync) || content.trim() === "/mc status")) {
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
        if (!resumeTask && /^\/mc(?:\s|$)/.test(content)) {
          if (!standalone || uploads.length)
            fail("Use a standalone text command");
          const [rawLine, ...lines] = content.trim().split("\n");
          const line = rawLine.trim();
          const [, cmd, arg = ""] =
            line.match(/^\/mc(?: +([a-z]+)(?: +(.+))?)?$/) ?? [];
          const host = sessionServers.get(sessionId);
          if (cmd === "expose" && host) {
            if (!arg && !lines.length) return await done(host.available.size ?
              table(["T3 server","Access"], [...host.available.keys()].map(n=>[n,host.enabled.has(n)?"Enabled":"Off"])) :
              "No eligible stdio servers supplied by this ACP client. In a T3 agent thread use multica_t3_request.");
            const [name,mode,extra]=arg.split(/ +/);
            if(lines.length || extra || !host.available.has(name) || !["on","off"].includes(mode))
              return await usageError("Use /mc:expose SERVER on|off");
            if(mode==="on"){
              const {checks}=await import("./local.js");
              if(checks().includes(name))return await usageError("A local profile already uses this name.");
              await allow("Enable T3 server "+name+" for this session", "Each tool call and report requires separate approval.");
              host.enabled.add(name);
            } else host.enabled.delete(name);
            return await done(name+" · "+mode);
          }
          if (cmd === "bridge" || cmd === "local" || cmd === "track" || cmd === "untrack" || cmd === "tasks" || cmd === "result") {
            const { TaskRegistry, InputError } = await import("./tasks.js");
            const registry = new TaskRegistry(api);
            try {
              if (cmd === "bridge") {
                if (lines.length || !/^[\w-]{1,256}$/.test(arg))
                  return await usageError("Use /mc:bridge TASK_ID");
                const { bridgeTask } = await import("./local.js");
                const result = await bridgeTask(arg, cwd, signal, allow, registry,host);
                return await done("Follow-up task `" + result.receipt?.task_id + "`");
              }
              if (cmd === "local") {
                const { checks, localCheck,toolArgs,toolName } = await import("./local.js");
                if (!arg && !lines.length) return await done("Local checks · " + [...checks(),...(host?.enabled??[])].join(", "));
                const [name, task, extra] = arg.split(/ +/);
                if (extra || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name) || (task && !/^[\w-]{1,256}$/.test(task)))
                  return await usageError("Use /mc:local SERVER [TASK_ID] with optional JSON on the next line");
                let selection = {};
                if (lines.length) {
                  try {
                    selection = z.strictObject({tool:toolName.optional(),arguments:toolArgs.optional(),cursor:z.string().min(1).max(4096).optional()}).parse(JSON.parse(lines.join("\n")));
                  } catch { return await usageError("Expected JSON with tool and arguments or cursor."); }
                }
                const result = await localCheck(name, cwd, signal, allow, registry, task, selection,false,host);
                return await done((result.receipt ? "Follow-up task `" + result.receipt.task_id + "`" : "Local only") +
                  "\n\n    " + result.output.replace(/\n/g, "\n    "));
              }
              if (cmd === "untrack") {
                if (lines.length || !/^[\w-]{1,256}$/.test(arg))
                  return await usageError("Use /mc:untrack TASK_ID");
                if (!remote || !registry.untrack(remote,arg))
                  return await usageError("No matching ACP task shared from this chat.");
                return await done("Removed `" + arg + "` from the registry. Remote work and other tasks are unchanged.");
              }
              if (cmd === "track") {
                if (lines.length || arg) return await usageError("Use /mc:track");
                if (!remote || !state.task) return await usageError("No chat run to track.");
                const task = String(state.task);
                await allow("Share this task with Multica MCP clients",
                  "Allow clients with the same login and adapter home to inspect task " +
                  task + " (events, results, usage and files) and send follow-ups in this chat with " + agent.name + ".");
                registry.track({task, agent:agent.id, chat:remote, group_id:null});
                return await done("Tracking `" + task + "` in /mc:tasks and multica_list_tasks.");
              }
              if (cmd === "tasks") {
                if (lines.length || !["", "refresh", "active", "failed"].includes(arg))
                  return await usageError("Use /mc:tasks [refresh | active | failed]");
                const {tasks} = registry.list({
                  limit:10, offset:0, status:arg === "refresh" ? undefined : arg,
                });
                if (!tasks.length) return await done("No matching tasks. Use /mc:track to share the last chat task.");
                const fresh = arg === "refresh"
                  ? await registry.batch(tasks.map(t => t.task_id), signal) : undefined;
                return await done(
                  (fresh ? "### Latest task status" : "### Saved task status · /mc:tasks refresh for live status") +
                  "\n\n" + table(["Task", "Agent", "Source", "Group", "Status"], tasks.map((t,i) => [
                    t.task_id, catalog.find(a => a.id === t.agent_id)?.name ?? t.agent_id,
                    t.source, t.group_id, fresh?.[i].status ?? t.status,
                  ])) + "\n\nUse `/mc:result TASK_ID` to read a reply.",
                );
              }
              if (lines.length || !/^[\w-]{1,256}$/.test(arg))
                return await usageError("Use /mc:result TASK_ID");
              const {status,rows,position,total} = await registry.inspect(arg,signal);
              const text = filterCommandOutput(rows.map(m => m.content).join("\n\n"),24000);
              return await done("`" + arg + "` · " + status +
                (position ? " · " + position + " of " + total : "") +
                (text ? "\n\n" + text : ""));
            } catch (e) {
              if (e instanceof InputError) return await usageError(e.message);
              throw e;
            } finally {
              registry.close();
            }
          }
          if (cmd === "sync") {
            if (lines.length || !["", "all"].includes(arg))
              return await usageError("Use mc: sync [all]");
            if (!(await pull(arg === "all")))
              return await done("No remote chat yet. Send a message first.");
            return await done("Multica chat synced.");
          }
          if (cmd === "files" || cmd === "download") {
            if (lines.length || (cmd === "files" ? arg : !arg))
              return await usageError("Use mc: files or mc: download ID");
            if (!remote)
              return await done("No remote chat yet. Send a message first.");
            const files = (await api.history(remote, signal)).flatMap(
              (m) => m.attachments ?? [],
            );
            if (cmd === "files")
              return await done(
                (await show(files.reverse())) || "No attachments in this chat.",
              );
            const file = files.find((f) => f.id === arg);
            if (!file)
              fail("Attachment not found in this chat. Use mc: files.");
            return await done(
              await viewer.view(sessionId, file, signal, allow, false),
            );
          }
          if (cmd === "handoff") {
            if (
              lines.length ||
              !["", "status", "preview", "compact", "on", "off"].includes(arg)
            )
              return await usageError("Use mc: handoff [status|preview|compact|on|off]");
            if (arg === "compact" || arg === "on" || arg === "off")
              transfer.mode(sessionId, arg);
            const preview = transfer.preview(sessionId);
            return await done(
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
              return await usageError("Use mc: memory [on|off] or mc: forget");
            if (cmd === "forget") {
              prefixes.clear(sessionId);
              memory.clear(sessionId, true);
              transfer.mode(sessionId, "off");
              return await done(
                "Local memory and transcript cleared. Handoff cleared and disabled. Memory and transcript caching disabled for this session. T3 and Multica history unchanged.",
              );
            }
            if (arg === "on") memory.enable(sessionId);
            if (arg === "off") { prefixes.clear(sessionId); memory.clear(sessionId, false); }
            return await done(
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
            const availability = (await api.agents()).find(a => a.id === agent.id)?.runtime_availability ?? "unknown";
            const queue = remote ? await api.pending(remote, signal)
              .then(p => queueState(p, String(state.task ?? "")).label)
              .catch(() => { signal.throwIfAborted(); return "Unavailable"; }) : "Idle";
            const icon = availability === "online" ? "🟢" : availability === "offline" ? "🔴" : "⚪";
            const notice = formatStaleVersionNotice(versionStatus);
            if (versionStatus.outdated && versionStatus.installed) {
              warnedVersions.set(sessionId, versionStatus.installed);
            }
            return await done(
              metrics(icon + " " + cell(agent.name) + " · " + cell(availability), [
                ["Adapter", versionStatus.label],
                ["Workspace", parsed.workspace || api.c.workspace],
                ["Mode", "Chat"],
                ["Chat queue", queue],
                ["Streaming", streamMode === "ws" ? "WebSocket" : "Polling"],
                ["Memory", memory.status(sessionId).replace(/^memory /, "")],
                ["Handoff", transfer.summary(sessionId)],
                ["Context", pinned.length + (pinned.length === 1 ? " file" : " files")],
                ["Issue", state.issue || "—"],
                ["Last chat run", state.task || "—"],
              ]) + (notice ? "\n\n" + notice : ""),
            );
          }
          if (cmd === "usage")
            return await done(
              state.task
                ? (await usage(api, String(state.task), signal, true)) ||
                    "No reported usage"
                : "No chat run",
            );
          if (cmd === "context") {
            const parts = arg.trim().split(/\s+/).filter(Boolean);
            const sub = parts[0];
            if (!sub || sub === "list") {
              const pinned = pinnedPaths(sessionId);
              if (!pinned.length)
                return await done(
                  "No pinned context files. Use /mc context add PATH [PATH...]",
                );
              const rows = pinned.map((p) => {
                try {
                  const s = snapshot(cwd, p);
                  return [p, s.bytes + " B"];
                } catch {
                  return [p, "Unavailable"];
                }
              });
              return await done(
                table(["Pinned file", "Size"], rows) +
                  "\n\nPinned files stay local until you run /mc file.",
              );
            }
            if (sub === "clear") {
              db.prepare("DELETE FROM context_files WHERE session=?").run(
                sessionId,
              );
              return await done("Cleared pinned context files.");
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
                return await done(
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
              return await done(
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
            return await done(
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
            return await done("Unlinked");
          }
          if (cmd === "runs" || cmd === "post") {
            if (!state.issue) fail("Use /mc link KEY first");
            if (cmd === "runs")
              return await done(await report(api, String(state.issue), signal));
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
            return await done(
              "Posted to " +
                item.identifier +
                ". Check /mc runs for execution status.",
            );
          }
          if (cmd === "review" || cmd === "apply") {
            const patchSet = patches.get(sessionId);
            if (!patchSet) fail("No pending patch from /mc file");
            if (cmd === "review")
              return await done("```diff\n" + patchSet.diff + "```");
            const names = patchSet.edits.map((e) => e.file.name).join(", ");
            await allow("Apply " + names, patchSet.diff, patchSet);
            commitPatches(patchSet);
            patches.delete(sessionId);
            return await done("Applied " + names);
          }
          if (cmd !== "file") {
            commandFailed = true;
            return await done("> ⚠️ Unknown command or invalid arguments.\n\n" + commandHelp(false));
          }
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
        const historyPrefix = resumeTask ? "" : transfer.preview(sessionId);
        if (historyPrefix)
          await allow(
            "Share filtered T3 history with " +
              agent.name +
              " (" +
              Buffer.byteLength(historyPrefix) +
              " bytes)",
            historyPrefix,
          );
        const attachmentIds = await uploadAttachments(agent.name);
        if (!resumeTask) patches.delete(sessionId);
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
            attachmentIds,
          );
          // The server accepted this turn even if T3 stops waiting before a reply.
          sync.markSent(sessionId, activeRemote, result.message_id, attachmentIds);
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
        if (resumeTask) {
          sent = { task_id: resumeTask, message_id: "" };
          await think("[Multica] Reconnected to the existing run.\n");
        } else try {
          sent = await send();
        } catch (e) {
          if (!(e instanceof MulticaError) || e.status !== 404) throw e;
          activeRemote = await recreateRemote(sessionId);
          await say(deletionNotice(sessionId));
          sent = await send();
        }
        db.prepare("INSERT OR IGNORE INTO chat_pending(session,remote,task) VALUES(?,?,?)").run(sessionId, activeRemote, sent.task_id);
        const earlier = new Set(pendingIds().filter(id => id !== sent.task_id));
        db.prepare("UPDATE tracking SET task=? WHERE session=?").run(
          sent.task_id,
          sessionId,
        );
        const previousSeq = Number(db.prepare(
          "SELECT cursor FROM chat_pending WHERE session=? AND remote=? AND task=?",
        ).get(sessionId, activeRemote, sent.task_id)?.cursor ?? -1);
        const scopeKey = JSON.stringify([activeRemote, sent.task_id]);
        const prefix = prefixes.take(sessionId, scopeKey, previousSeq);
        const batch = cursorBatch(seq => saveCursor.run(seq, sessionId, activeRemote, sent.task_id));
        let completed = false;
        let live = prefix ?? "",
          pendingWake = false,
          wakeNow: (() => void) | undefined;

        const notifyWake = () => {
          pendingWake = true;
          const fn = wakeNow;
          wakeNow = undefined;
          fn?.();
        };
        const tools = new TaskTools();
        let finalAnswer: string | undefined;
        const startTool = async (event: TaskChunk) => {
          const call = formatToolCall(sent.task_id, event);
          // Multica paths belong to the remote runtime.
          delete call.locations;
          await toolCall(call);
        };
        const stream = new ChatEvents(
          sent.task_id,
          previousSeq,
          async (event) => {
            signal.throwIfAborted();
            if (event.type === "tool_use") {
              if (tools.start(event)) await startTool(event);
            } else if (event.type === "tool_result") {
              const result = tools.finish(event);
              const update = result && formatToolResult(sent.task_id, result);
              if (update) await toolUpdate(update);
            } else if (event.type === "text" && event.content) {
              // Once the reply is known, a partial history page must not emit
              // an isolated suffix before the complete answer.
              if (
                finalAnswer !== undefined &&
                !finalAnswer.startsWith(event.content, live.length)
              )
                return;
              await say(event.content);
              live += event.content;
            }
          },
          async (history) => {
            live = tools.restore(history, previousSeq);
            for (const start of tools.open.values()) await startTool(start);
          },
          notifyWake,
          batch.advance,
          prefix !== undefined,
        );
        let httpSeq = prefix === undefined ? -1 : previousSeq;
        const readEvents = async () => {
          const request =
            httpSeq < 0 && previousSeq >= 0
              ? resumeChunks(api, sent.task_id, previousSeq, signal)
              : chunks(api, sent.task_id, httpSeq, signal);
          const events = await request.catch(() => {
            signal.throwIfAborted();
            return [];
          });
          if (events.length && events[events.length - 1].seq >= previousSeq) {
            httpSeq = events[events.length - 1].seq;
            stream.history(events);
          }
          await stream.flush();
        };
        const unwatch = realtime.watch(sent.task_id, {
          sessionId: activeRemote,
          onEvent: (event) => stream.push(event),
          // onEvent already includes text in the same sequence as tools.
          onText() {},
          onSignal: notifyWake,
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
          let idle = 0;
          let lastQueueLabel = "";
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
            let snapshot: Message[] | undefined;
            if (earlier.size && activeRemote === remote) {
              const ready = [...earlier].filter(id => id !== pending.task_id &&
                !pending.queued_tasks?.some(q => q.task_id === id));
              if (ready.length) {
                snapshot = await api.history(activeRemote, signal);
                const history = snapshot.filter(
                  m => m.role === "assistant" && m.task_id && ready.includes(m.task_id),
                );
                await sync.pull(sessionId, activeRemote, history, "", false, say, show);
                for (const m of history) {
                  earlier.delete(m.task_id!);
                  clearPending(activeRemote, m.task_id!);
                }
              }
            }
            if (
              pending.task_id === sent.task_id ||
              pending.queued_tasks?.some((t) => t.task_id === sent.task_id)
            ) {
              if (pending.task_id === sent.task_id && pending.status !== "queued") {
                await readEvents();
                batch.flush();
              }
              const queue = queueState(pending, sent.task_id);
              if (queue.queued && lastQueueLabel !== queue.label) {
                lastQueueLabel = queue.label;
                await think("[Multica] " + queue.label + " · Waiting for the reply automatically.\n");
              } else if (!queue.queued && lastQueueLabel) {
                lastQueueLabel = "";
                await think("[Multica] Running\n");
              }
              continue;
            }
            await stream.flush();
            const history = snapshot ?? await api.history(activeRemote, signal);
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
            unwatch();
            await stream.flush();
            const answer = replies.map((m) => m.content).join("\n\n");
            finalAnswer = replies.some(m => m.failure_reason) ? "" : answer;
            await readEvents();
            for (const m of replies) {
              if (m.failure_reason)
                throw new acp.RequestError(
                  -32000,
                  "Remote task failed. Check Multica.",
                );
            }
            if (!resumeTask && !sharedFiles.length && !uploads.length && standalone)
              memory.remember(sessionId, content, answer);
            if (answer.startsWith(live)) await say(answer.slice(live.length));
            else if (!live.endsWith(answer)) await say("\n\n" + answer);
            const attachments = await show(
              replies.flatMap((m) => m.attachments ?? []),
            );
            if (attachments) await say("\n\n" + attachments);
            for (const m of history)
              if (m.id === sent.message_id || m.task_id === sent.task_id)
                sync.mark(sessionId, activeRemote, m);
            completed = true;
            clearPending(activeRemote, sent.task_id);
            if (deferSync && activeRemote === remote) {
              // This turn is already marked. Deliver only unseen web messages and late files.
              await sync.pull(sessionId, activeRemote, history, "", false, say, show);
            }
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
          // A failed notification must not move the resume cursor past it.
          const delivered = await stream.flush().then(() => true, () => false);
          if (!completed) {
            batch.flush();
            if (delivered && !tools.open.size && finalAnswer === undefined &&
                (prefix !== undefined || httpSeq >= previousSeq) && memory.read(sessionId).enabled)
              prefixes.save(sessionId, scopeKey, stream.cursor, live);
          }
          for (const toolCallId of tools.open.keys()) {
            await toolUpdate({
              toolCallId, status: "failed",
              content: [{ type: "content", content: { type: "text", text: "Tracking ended without a remote result." } }],
            }).catch(() => {});
          }
        }
      } catch (e) {
        commandFailed = true;
        if (commandId && !signal.aborted && e instanceof acp.RequestError) {
          const detail = e.message.includes("No pending patch")
            ? "No pending patch. Run `/mc:file PATH` first, then check `/mc:review`."
            : cell(e.message.replace(/^.*?error -?\d+: /i, ""));
          await emit(sessionId, {id:"local",role:"assistant",content:banner(true) + "> " + detail});
        }
        if (ctl.signal.aborted) return { stopReason: "cancelled" };
        if (signal.aborted)
          throw new acp.RequestError(
            -32000,
            "Timed out. Remote work may continue. Use /mc:sync before retrying.",
          );
        throw e;
      } finally {
        active.delete(sessionId);
        if (commandId) {
          await conn.client.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: commandId,
              rawOutput: { exitCode: commandFailed || signal.aborted ? 1 : 0 },
              status: commandFailed || signal.aborted ? "failed" : "completed",
            },
          }).catch(() => {});
        }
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
