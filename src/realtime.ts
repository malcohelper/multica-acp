import { z } from "zod";
import type { config } from "./api.js";

const frameSchema = z.object({
  type: z.string(),
  payload: z.unknown().optional(),
});
const taskMessageSchema = z.object({
  task_id: z.string(),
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
export type RealtimeTaskMessage = z.infer<typeof taskMessageSchema>;
const chatEventSchema = z.object({
  chat_session_id: z.string().optional(),
  task_id: z.string().optional(),
});

export type RealtimeStatus = "connected" | "connecting" | "offline";

export interface TaskWatcher {
  sessionId: string;
  onText: (seq: number, content: string) => void;
  onEvent?: (msg: RealtimeTaskMessage) => void;
  onSignal: (kind: "message" | "done" | "failed" | "cancelled") => void;
}

const HEARTBEAT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 2_500;

export function toWebSocketUrl(server: string, workspace: string): string {
  const url = new URL(server);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const base = url.pathname.replace(/\/$/, "");
  url.pathname = base + "/ws";
  url.searchParams.set("workspace_id", workspace);
  url.searchParams.set("task_messages", "subscribed");
  return url.href;
}

export class RealtimeClient {
  private ws: WebSocket | null = null;
  private state: RealtimeStatus = "offline";
  private closed = false;
  private connectPromise: Promise<boolean> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private disconnect?: () => void;
  private retry?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private watchers = new Map<string, TaskWatcher>();

  constructor(private readonly c: ReturnType<typeof config>) {}

  status(): RealtimeStatus {
    return this.state;
  }

  async ensureConnected(timeoutMs = CONNECT_TIMEOUT_MS): Promise<boolean> {
    if (this.closed || typeof globalThis.WebSocket !== "function") return false;
    if (this.state === "connected" && this.ws?.readyState === WebSocket.OPEN) {
      return true;
    }
    if (!this.connectPromise) {
      this.cancelRetry();
      this.connectPromise = this.open(timeoutMs).finally(() => {
        this.connectPromise = null;
        if (this.state === "offline") this.scheduleRetry();
      });
    }
    return this.connectPromise;
  }

  private cancelRetry() {
    clearTimeout(this.retry);
    this.retry = undefined;
  }

  private scheduleRetry() {
    if (
      this.closed ||
      this.retry ||
      !this.watchers.size ||
      this.state !== "offline"
    )
      return;
    const delay = Math.min(1000 * 2 ** Math.min(this.attempts++, 5), 30_000);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.watchers.size) void this.ensureConnected();
    }, delay);
    this.retry.unref?.();
  }

  watch(taskId: string, watcher: TaskWatcher): () => void {
    this.watchers.set(taskId, watcher);
    this.scheduleRetry();
    if (this.state === "connected" && this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: "subscribe", payload: { scope: "task", id: taskId } });
    }
    return () => {
      if (this.watchers.get(taskId) !== watcher) return;
      this.watchers.delete(taskId);
      if (!this.watchers.size) {
        this.cancelRetry();
        this.attempts = 0;
      }
      if (
        this.state === "connected" &&
        this.ws?.readyState === WebSocket.OPEN
      ) {
        this.send({
          type: "unsubscribe",
          payload: { scope: "task", id: taskId },
        });
      }
    };
  }

  close() {
    this.closed = true;
    this.clearHeartbeat();
    this.watchers.clear();
    this.cancelRetry();
    this.disconnect?.();
  }

  private open(timeoutMs: number): Promise<boolean> {
    this.state = "connecting";
    return new Promise<boolean>((resolve) => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        clearTimeout(deadline);
        settled = true;
        resolve(ok);
      };
      let socket: WebSocket;
      try {
        socket = new WebSocket(toWebSocketUrl(this.c.server, this.c.workspace));
      } catch {
        this.state = "offline";
        return finish(false);
      }
      this.ws = socket;

      socket.addEventListener("open", () => {
        if (this.ws !== socket || this.closed) {
          socket.close();
          return finish(false);
        }
        this.send({ type: "auth", payload: { token: this.c.token } });
      });

      socket.addEventListener("message", (event) => {
        if (this.ws !== socket || typeof event.data !== "string") return;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(event.data);
        } catch {
          return;
        }
        const frame = frameSchema.safeParse(parsedJson);
        if (!frame.success) return;
        const { type, payload } = frame.data;
        if (type === "auth_ack") {
          if (settled) return;
          this.attempts = 0;
          this.state = "connected";
          this.startHeartbeat();
          for (const taskId of this.watchers.keys()) {
            this.send({
              type: "subscribe",
              payload: { scope: "task", id: taskId },
            });
          }
          return finish(true);
        }
        if (this.state !== "connected") return;
        if (type === "pong" || type.endsWith("_ack")) return;
        if (type === "task:message") {
          const msg = taskMessageSchema.safeParse(payload);
          if (!msg.success) return;
          const w = this.watchers.get(msg.data.task_id);
          if (w) {
            w.onEvent?.(msg.data);
            if (msg.data.type === "text" && msg.data.content) {
              w.onText(msg.data.seq, msg.data.content);
            }
          }
          return;
        }
        if (
          type === "task:completed" ||
          type === "task:failed" ||
          type === "task:cancelled"
        ) {
          const ev = chatEventSchema.safeParse(payload);
          if (!ev.success || !ev.data.task_id) return;
          const w = this.watchers.get(ev.data.task_id);
          if (!w) return;
          const kind =
            type === "task:completed"
              ? "done"
              : type === "task:failed"
                ? "failed"
                : "cancelled";
          w.onSignal(kind);
          return;
        }
        if (
          type === "chat:done" ||
          type === "chat:message" ||
          type === "chat:cancel_finalized"
        ) {
          const ev = chatEventSchema.safeParse(payload);
          if (!ev.success) return;
          const kind = type === "chat:message" ? "message" : "done";
          if (ev.data.task_id) {
            const w = this.watchers.get(ev.data.task_id);
            if (w) {
              w.onSignal(kind);
              return;
            }
          }
          if (ev.data.chat_session_id) {
            for (const w of this.watchers.values()) {
              if (w.sessionId === ev.data.chat_session_id) w.onSignal(kind);
            }
          }
        }
      });

      const drop = () => {
        if (this.ws !== socket) return;
        this.clearHeartbeat();
        this.ws = null;
        this.disconnect = undefined;
        this.state = "offline";
        finish(false);
        try {
          socket.close();
        } catch {
          /* already closed */
        }
        this.scheduleRetry();
      };
      this.disconnect = drop;
      deadline = setTimeout(drop, timeoutMs);
      socket.addEventListener("close", drop);
      socket.addEventListener("error", drop);
    });
  }

  private send(frame: unknown) {
    try {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(frame));
      }
    } catch {
      this.disconnect?.();
    }
  }

  private startHeartbeat() {
    this.clearHeartbeat();
    this.heartbeat = setInterval(() => {
      if (
        this.state === "connected" &&
        this.ws?.readyState === WebSocket.OPEN
      ) {
        this.send({ type: "ping" });
      }
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  private clearHeartbeat() {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}
