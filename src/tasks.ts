import { createHash, createHmac } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { API, home, MulticaError, queueState, type Message } from "./api.js";

export class InputError extends Error {}
type Ref = {
  task: string;
  agent: string;
  chat: string;
  group_id: string | null;
};
type Snapshot = {
  status: string;
  position?: number | null;
  total?: number;
  rows: Message[];
};

export function matchingReplies(history: Message[], task: string) {
  return history.filter((m) => m.role === "assistant" && m.task_id === task);
}

type Filters = {
  agent_id?: string;
  group_id?: string;
  status?: string;
  source?: string;
  offset: number;
  limit: number;
};
type ListedTask = {
  task_id: string;
  agent_id: string;
  group_id: string | null;
  parent_task_id: string | null;
  source: string;
  status: string;
  tracked_at: string | null;
  checked_at: string | null;
};

export class TaskRegistry {
  private readonly db = new DatabaseSync(join(home, "mcp.sqlite"));
  private readonly scope: string;
  constructor(private readonly api: API) {
    this.scope = createHash("sha256")
      .update(JSON.stringify([api.c.server, api.c.workspace, api.c.token]))
      .digest("hex");
    // Keep the original mappings readable, including during a rolling upgrade.
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS tasks(scope TEXT,task TEXT,agent TEXT,chat TEXT,PRIMARY KEY(scope,task));
      CREATE INDEX IF NOT EXISTS tasks_by_scope ON tasks(scope);
      CREATE TABLE IF NOT EXISTS task_details(
        scope TEXT,task TEXT,source TEXT DEFAULT 'mcp',group_id TEXT,parent TEXT,
        status TEXT,tracked_at TEXT,checked_at TEXT,PRIMARY KEY(scope,task));
      CREATE TABLE IF NOT EXISTS workspace_bindings(
        scope TEXT,task TEXT,location TEXT,branch TEXT,head TEXT,PRIMARY KEY(scope,task));
      CREATE TABLE IF NOT EXISTS permission_log(
        scope TEXT,thread TEXT,at TEXT,agent TEXT,label TEXT,step TEXT,decision TEXT);
      CREATE INDEX IF NOT EXISTS permission_log_scope ON permission_log(scope,thread);
      CREATE TABLE IF NOT EXISTS local_executions(
        scope TEXT,task TEXT,PRIMARY KEY(scope,task));
      CREATE TABLE IF NOT EXISTS dispatches(
        scope TEXT,request TEXT,digest TEXT,chat TEXT,task TEXT,message_id TEXT,
        PRIMARY KEY(scope,request));`);
  }

  close() {
    this.db.close();
  }

  workspaceBinding(
    task: string,
    action: "bind" | "inspect" | "unbind",
    current?: { root: string; branch: string | null; commit: string | null },
  ) {
    this.lookup(task);
    if (action === "unbind") {
      this.db
        .prepare("DELETE FROM workspace_bindings WHERE scope=? AND task=?")
        .run(this.scope, task);
      return { bound: false };
    }
    if (!current) throw new InputError("No accessible Git worktree.");
    const location = createHmac("sha256", this.scope)
      .update(current.root)
      .digest("hex");
    if (action === "bind") {
      this.db
        .prepare("INSERT OR IGNORE INTO workspace_bindings VALUES(?,?,?,?,?)")
        .run(this.scope, task, location, current.branch, current.commit);
    }
    const saved = this.db
      .prepare(
        "SELECT location,branch,head FROM workspace_bindings WHERE scope=? AND task=?",
      )
      .get(this.scope, task);
    if (!saved) return { bound: false };
    if (saved.location !== location)
      return { bound: true, same_worktree: false };
    return {
      bound: true,
      same_worktree: true,
      branch_changed: saved.branch !== current.branch,
      head_changed: saved.head !== current.commit,
    };
  }

  logPermission(
    thread: string,
    agent: string,
    label: string,
    step: string,
    decision: string,
  ) {
    this.db
      .prepare(
        "INSERT INTO permission_log(scope,thread,at,agent,label,step,decision) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        this.scope,
        thread,
        new Date().toISOString(),
        agent,
        label,
        step,
        decision,
      );
    this.db
      .prepare(
        "DELETE FROM permission_log WHERE rowid IN (SELECT rowid FROM permission_log WHERE scope=? AND thread=? ORDER BY rowid DESC LIMIT -1 OFFSET 200)",
      )
      .run(this.scope, thread);
  }
  permissionLog(thread: string, limit: number) {
    return this.db
      .prepare(
        "SELECT at,agent,label,step,decision FROM permission_log WHERE scope=? AND thread=? ORDER BY rowid DESC LIMIT ?",
      )
      .all(this.scope, thread, limit);
  }

  assertLocalAvailable(task: string) {
    if (
      this.db
        .prepare("SELECT 1 FROM local_executions WHERE scope=? AND task=?")
        .get(this.scope, task)
    )
      throw new InputError(
        "Local request already started. Check the previous result before requesting another action.",
      );
  }

  claimLocal(task: string) {
    this.lookup(task);
    const claim = this.db
      .prepare("INSERT OR IGNORE INTO local_executions(scope,task) VALUES(?,?)")
      .run(this.scope, task);
    if (!claim.changes)
      throw new InputError(
        "Local request already started. Check the previous result before requesting another action.",
      );
  }

  lookup(taskId: string) {
    const ref = this.db
      .prepare(
        `SELECT task,agent,chat,group_id FROM tasks
      LEFT JOIN task_details USING(scope,task) WHERE scope=? AND task=?`,
      )
      .get(this.scope, taskId) as Ref | undefined;
    if (!ref)
      throw new InputError("Unknown MCP task for this workspace and login.");
    return ref;
  }

  dashboard({
    offset,
    agent_id,
    group_id,
    source,
  }: Omit<Filters, "status" | "limit">) {
    const { where, args } = this.taskFilter({ agent_id, group_id, source });
    const rows = this.db
      .prepare(
        `SELECT agent,COALESCE(status,'unknown') AS state,COUNT(*) AS n,COUNT(checked_at) AS checked,MAX(checked_at) AS latest
    FROM tasks LEFT JOIN task_details USING(scope,task) WHERE ${where}
    GROUP BY agent,COALESCE(status,'unknown') ORDER BY agent,state`,
      )
      .iterate(...args);
    const summary = () => ({
      total: 0,
      active: 0,
      unchecked: 0,
      last_checked_at: null as string | null,
      by_status: {} as Record<string, number>,
    });
    const totals = summary();
    const agents: Array<ReturnType<typeof summary> & { agent_id: string }> = [];
    let count = 0;
    let current: (typeof agents)[number] | undefined;
    for (const row of rows) {
      const agent = String(row.agent);
      if (!current || current.agent_id !== agent) {
        current = { agent_id: agent, ...summary() };
        if (count >= offset && agents.length < 20) agents.push(current);
        count++;
      }
      const state = String(row.state);
      const n = Number(row.n);
      for (const item of [totals, current]) {
        item.total += n;
        item.unchecked += n - Number(row.checked);
        if (state !== "completed" && state !== "failed") item.active += n;
        item.by_status[state] = (item.by_status[state] ?? 0) + n;
        if (
          typeof row.latest === "string" &&
          row.latest > (item.last_checked_at ?? "")
        )
          item.last_checked_at = row.latest;
      }
    }
    return {
      cached: true,
      totals,
      agent_count: count,
      agents,
      next_offset: count > offset + 20 ? offset + 20 : null,
    };
  }

  private taskFilter({
    agent_id,
    group_id,
    status,
    source,
  }: Omit<Filters, "offset" | "limit">) {
    const conditions = ["scope=?"];
    const args = [this.scope];
    for (const [column, value] of [
      ["agent", agent_id],
      ["group_id", group_id],
      ["COALESCE(source,'mcp')", source],
    ]) {
      if (value) {
        conditions.push(column + "=?");
        args.push(value);
      }
    }
    if (status === "active")
      conditions.push(
        "COALESCE(status,'unknown') NOT IN ('completed','failed')",
      );
    else if (status) {
      conditions.push("COALESCE(status,'unknown')=?");
      args.push(status);
    }
    return { where: conditions.join(" AND "), args };
  }
  list({ offset, limit, ...filters }: Filters) {
    const { where, args } = this.taskFilter(filters);
    const tasks = this.db
      .prepare(
        `SELECT task AS task_id,agent AS agent_id,
      group_id,parent AS parent_task_id,COALESCE(source,'mcp') AS source,
      COALESCE(status,'unknown') AS status,tracked_at,checked_at FROM tasks
      LEFT JOIN task_details USING(scope,task) WHERE ${where}
      ORDER BY tasks.rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit + 1, offset) as ListedTask[];
    return {
      tasks: tasks.slice(0, limit),
      next_offset: tasks.length > limit ? offset + limit : null,
    };
  }

  private record(
    ref: Ref,
    source: "acp" | "mcp",
    parent?: string,
    request?: string,
    messageId?: string,
  ) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO tasks(scope,task,agent,chat) VALUES(?,?,?,?)",
        )
        .run(this.scope, ref.task, ref.agent, ref.chat);
      const existing = this.lookup(ref.task);
      if (existing.chat !== ref.chat || existing.agent !== ref.agent)
        throw new InputError("Task mapping conflict.");
      this.db
        .prepare(
          `INSERT OR IGNORE INTO task_details(scope,task,source,group_id,parent,status,tracked_at)
          VALUES(?,?,?,?,?,?,?)`,
        )
        .run(
          this.scope,
          ref.task,
          source,
          ref.group_id,
          parent ?? null,
          source === "acp" ? "unknown" : "accepted",
          new Date().toISOString(),
        );
      if (request)
        this.db
          .prepare(
            "UPDATE dispatches SET task=?,message_id=? WHERE scope=? AND request=?",
          )
          .run(ref.task, messageId!, this.scope, request);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  track(ref: Ref) {
    this.record(ref, "acp");
  }

  untrack(chat: string, task: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const deleted = this.db
        .prepare(
          `DELETE FROM tasks WHERE scope=? AND chat=? AND task=?
        AND EXISTS(SELECT 1 FROM task_details d WHERE d.scope=tasks.scope AND d.task=tasks.task AND d.source='acp')`,
        )
        .run(this.scope, chat, task);
      if (deleted.changes)
        this.db
          .prepare("DELETE FROM task_details WHERE scope=? AND task=?")
          .run(this.scope, task);
      this.db.exec("COMMIT");
      return Boolean(deleted.changes);
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  async send(
    agent: string,
    message: string,
    signal: AbortSignal,
    options: {
      follow_up_task_id?: string;
      group_id?: string;
      request_id?: string;
    },
  ) {
    const parent = options.follow_up_task_id;
    const prior = parent ? this.lookup(parent) : undefined;
    if (prior && prior.agent !== agent)
      throw new InputError("Follow-up agent mismatch.");
    const group_id = options.group_id ?? prior?.group_id ?? null;
    signal.throwIfAborted();
    // Claim before creating a chat. Never hold a SQLite transaction over HTTP.
    const request =
      options.request_id &&
      createHash("sha256").update(options.request_id).digest("hex");
    if (request) {
      const digest = createHmac("sha256", this.api.c.token)
        .update(JSON.stringify([agent, message, parent, group_id]))
        .digest("hex");
      const claimed = this.db
        .prepare(
          "INSERT OR IGNORE INTO dispatches(scope,request,digest) VALUES(?,?,?)",
        )
        .run(this.scope, request, digest);
      if (!claimed.changes) {
        const saved = this.db
          .prepare("SELECT * FROM dispatches WHERE scope=? AND request=?")
          .get(this.scope, request)!;
        if (saved.digest !== digest)
          throw new InputError("request_id already used for a different task.");
        if (!saved.task)
          throw new InputError(
            "Send in progress or delivery uncertain. Check Multica" +
              (saved.chat ? " chat " + saved.chat : "") +
              " before retrying.",
          );
        return {
          task_id: saved.task,
          message_id: saved.message_id,
          chat_id: saved.chat,
          agent_id: agent,
          group_id,
          status: "accepted",
          replayed: true,
        };
      }
    }
    let chat = prior?.chat;
    let posting = false;
    try {
      chat ??= (await this.api.create(agent, signal)).id;
      if (request)
        this.db
          .prepare("UPDATE dispatches SET chat=? WHERE scope=? AND request=?")
          .run(chat, this.scope, request);
      signal.throwIfAborted();
      posting = true;
      const sent = await this.api.send(chat, message, signal);
      this.record(
        { task: sent.task_id, agent, chat, group_id },
        "mcp",
        parent,
        request,
        sent.message_id,
      );
      return {
        ...sent,
        chat_id: chat,
        agent_id: agent,
        group_id,
        status: "accepted",
      };
    } catch (e) {
      if (
        !posting ||
        (e instanceof MulticaError &&
          e.status >= 400 &&
          e.status < 500 &&
          e.status !== 408)
      ) {
        if (request)
          this.db
            .prepare("DELETE FROM dispatches WHERE scope=? AND request=?")
            .run(this.scope, request);
        throw e;
      }
      throw new InputError(
        "Delivery uncertain. Check Multica chat " + chat + " before retrying.",
      );
    }
  }

  private async inspectChat(
    chat: string,
    ids: string[],
    signal: AbortSignal,
    partial = false,
  ) {
    const pending = await this.api.pending(chat, signal);
    const results = new Map<string, Snapshot>();
    // Index only the requested replies. A group refresh scans history once
    // even when every task belongs to the same long-running conversation.
    let history: Map<string, Message[]> | null | undefined;
    const requested = new Set(ids);
    const save = this.db.prepare(
      `INSERT INTO task_details(scope,task,status,checked_at)
        SELECT scope,task,?,? FROM tasks WHERE scope=? AND task=?
        ON CONFLICT(scope,task) DO UPDATE SET status=excluded.status,checked_at=excluded.checked_at
        WHERE task_details.status NOT IN ('completed','failed') OR excluded.status IN ('completed','failed')`,
    );
    for (const task of ids) {
      const { position, total, queued } = queueState(pending, task);
      let state: Snapshot;
      if (position) {
        state = {
          status: queued ? "queued" : "running",
          position: queued ? position : null,
          total,
          rows: [],
        };
      } else {
        if (history === undefined) {
          try {
            const messages = await this.api.history(chat, signal);
            history = new Map();
            for (const message of messages) {
              const id = message.task_id;
              if (!id || message.role !== "assistant" || !requested.has(id))
                continue;
              const group = history.get(id) ?? [];
              group.push(message);
              history.set(id, group);
            }
          } catch (e) {
            if (!partial) throw e;
            history = null;
          }
        }
        if (history === null) {
          results.set(task, { status: "unavailable", rows: [] });
          continue;
        }
        const rows = history.get(task) ?? [];
        state = {
          status: rows.some((m) => m.failure_reason)
            ? "failed"
            : rows.length
              ? "completed"
              : "awaiting_reply",
          rows,
        };
      }
      signal.throwIfAborted();
      save.run(state.status, new Date().toISOString(), this.scope, task);
      results.set(task, state);
    }
    return results;
  }

  async inspect(task: string, signal: AbortSignal) {
    const { chat } = this.lookup(task);
    return (await this.inspectChat(chat, [task], signal)).get(task)!;
  }

  async groupStatus(group_id: string, offset: number, signal: AbortSignal) {
    const page = this.list({ group_id, offset, limit: 20 });
    const states = await this.batch(
      page.tasks.map((t) => t.task_id),
      signal,
    );
    const counts: Record<string, number> = {};
    const tasks = states.map((state, index) => {
      counts[state.status] = (counts[state.status] ?? 0) + 1;
      const { agent_id, parent_task_id } = page.tasks[index];
      return { ...state, agent_id, parent_task_id };
    });
    return {
      group_id,
      offset,
      next_offset: page.next_offset,
      page_counts: counts,
      tasks,
    };
  }

  async batch(
    ids: string[],
    signal: AbortSignal,
    onSingleReply?: (task: string, content: string) => void,
    onCompleted?: (task: string, rows: Message[]) => void,
  ) {
    const groups = new Map<string, string[]>();
    const results = new Map<string, Omit<Snapshot, "rows">>();
    for (const task of new Set(ids)) {
      try {
        const { chat } = this.lookup(task);
        const group = groups.get(chat) ?? [];
        group.push(task);
        groups.set(chat, group);
      } catch (e) {
        if (!(e instanceof InputError)) throw e;
        results.set(task, { status: "unknown" });
      }
    }
    // Bound the whole refresh, even if several chats are offline.
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    const chats = groups.entries();
    const worker = async () => {
      for (const [chat, tasks] of chats) {
        signal.throwIfAborted();
        try {
          deadline.throwIfAborted();
          const states = await this.inspectChat(chat, tasks, deadline, true);
          signal.throwIfAborted();
          for (const [task, { rows, ...state }] of states) {
            results.set(task, state);
            if (state.status === "completed") onCompleted?.(task, rows);
            if (
              state.status === "completed" &&
              rows.length === 1 &&
              typeof rows[0].content === "string"
            )
              onSingleReply?.(task, rows[0].content);
          }
        } catch {
          signal.throwIfAborted();
          for (const task of tasks)
            results.set(task, { status: "unavailable" });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, groups.size) }, worker));
    signal.throwIfAborted();
    return ids.map((task_id) => ({ task_id, ...results.get(task_id)! }));
  }
}
