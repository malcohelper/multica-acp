import type { TaskChunk } from "./api.js";

export function callId(event: TaskChunk, task = event.task_id) {
  return event.call_id || `${task}:${event.seq}`;
}

// Calls of the same type can overlap. Use arrival order only when the
// provider omits a result ID, never when it reports an unknown ID.
export class TaskTools {
  readonly open = new Map<string, TaskChunk>();

  start(event: TaskChunk) {
    const id = callId(event);
    if (this.open.has(id)) return false;
    this.open.set(id, event);
    return true;
  }

  finish(event: TaskChunk): TaskChunk | undefined {
    let id = event.call_id;
    if (!id) {
      for (const [candidate, start] of this.open) {
        if (!event.tool || event.tool === start.tool) {
          id = candidate;
          break;
        }
      }
    }
    if (!id) return;
    const start = this.open.get(id);
    if (!start) return;
    this.open.delete(id);
    return { ...event, call_id: id, tool: event.tool || start.tool };
  }

  // Rebuild only in memory. Do not persist command arguments or output.
  restore(events: TaskChunk[], cursor: number) {
    const text: string[] = [];
    let last = -1;
    for (const e of events) {
      if (e.seq > cursor) break;
      if (e.seq <= last) continue;
      last = e.seq;
      if (e.type === "tool_use") this.start(e);
      if (e.type === "tool_result") this.finish(e);
      if (e.type === "text" && e.content) text.push(e.content);
    }
    return text.join("");
  }
}

// HTTP supplies sorted history, including non-text events. WS may subscribe
// partway through a run. Never stream past a gap just because a higher seq
// arrived first. Only an HTTP snapshot may confirm a sparse sequence.
export class ChatEvents {
  private waiting = new Map<number, TaskChunk>();
  private restored: boolean;
  private scheduled: number;
  private chain = Promise.resolve();
  private failure?: { error: unknown };
  cursor: number;

  constructor(
    private task: string,
    previous: number,
    private deliver: (event: TaskChunk) => Promise<void>,
    private restore: (history: TaskChunk[]) => Promise<void>,
    private onGap?: () => void,
    private checkpoint?: (seq: number) => void,
    restored = false,
  ) {
    this.cursor = this.scheduled = previous;
    this.restored = restored || previous < 0;
  }

  private enqueue(fn: () => Promise<void>) {
    this.chain = this.chain.then(async () => {
      if (this.failure) return;
      try {
        await fn();
      } catch (error) {
        this.failure = { error };
      }
    });
  }

  private schedule(event: TaskChunk) {
    this.waiting.delete(event.seq);
    this.scheduled = event.seq;
    this.enqueue(async () => {
      await this.deliver(event);
      this.cursor = event.seq;
      this.checkpoint?.(this.cursor);
    });
  }

  private drain() {
    if (!this.restored) return;
    let next;
    while ((next = this.waiting.get(this.scheduled + 1))) this.schedule(next);
  }

  push(event: TaskChunk) {
    if (event.task_id !== this.task || event.seq <= this.scheduled) return;
    const wasEmpty = this.waiting.size === 0;
    this.waiting.set(event.seq, event);
    this.drain();
    if (wasEmpty && this.waiting.size) this.onGap?.();
  }

  history(events: TaskChunk[]) {
    if (!this.restored) {
      if (!events.length || events[events.length - 1].seq < this.scheduled)
        return;
      this.restored = true;
      this.enqueue(() => this.restore(events));
    }
    for (const e of events) {
      if (e.task_id === this.task && e.seq > this.scheduled)
        this.waiting.set(e.seq, e);
    }
    const through = events.at(-1)?.seq ?? -1;
    for (const seq of [...this.waiting.keys()].sort((a, b) => a - b)) {
      if (seq > through) break;
      this.schedule(this.waiting.get(seq)!);
    }
    this.drain();
  }

  async flush() {
    await this.chain;
    if (this.failure) throw this.failure.error;
  }
}
