import { setTimeout as wait } from "node:timers/promises";
type State = { task_id: string; status: string; local_request?: true };
type Change = State & { sequence: number; at: string };
export class TaskInbox {
  private sequence = 0;
  private events: Change[] = [];
  private last = new Map<string, string>();
  private listeners = new Set<() => void>();
  wake() {
    for (const listener of this.listeners) listener();
    this.listeners.clear();
  }
  async waitForChange(after: number, ms: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (ms > 0 && after === this.sequence && this.listeners.size < 20) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          this.listeners.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        signal.addEventListener("abort", finish, { once: true });
        this.listeners.add(finish);
      });
      signal.throwIfAborted();
    }
    return this.read(after);
  }
  record(rows: State[]) {
    const changes: Change[] = [];
    for (const { task_id, status, local_request } of rows) {
      if (this.last.get(task_id) === status) continue;
      changes.push({
        task_id,
        status,
        ...(local_request === true && status === "completed"
          ? { local_request: true as const }
          : {}),
        sequence: ++this.sequence,
        at: new Date().toISOString(),
      });
    }
    this.last = new Map(rows.map((r) => [r.task_id, r.status]));
    this.events = this.events.concat(changes).slice(-200);
    if (changes.length || !rows.length) this.wake();
    return changes;
  }
  read(after: number) {
    return {
      events: this.events.filter((e) => e.sequence > after),
      cursor: this.sequence,
      missed:
        after < this.sequence - this.events.length || after > this.sequence,
    };
  }
}
export class TaskWatch {
  private controller?: AbortController;
  private sleeper?: AbortController;
  private pending = false;
  notify() {
    if (!this.ids.length) return;
    this.pending = true;
    this.sleeper?.abort();
  }
  private ids: string[] = [];
  constructor(
    private refresh: (ids: string[], signal: AbortSignal) => Promise<State[]>,
    private delay = 15000,
  ) {}
  replace(ids: string[]) {
    this.controller?.abort();
    this.pending = false;
    this.ids = [...new Set(ids)];
    if (this.ids.length) {
      this.controller = new AbortController();
      void this.loop(this.controller.signal);
    }
    return { watching: [...this.ids] };
  }
  private async loop(signal: AbortSignal) {
    let delay = this.delay;
    while (!signal.aborted && this.ids.length) {
      try {
        if (!this.pending) {
          const sleeper = (this.sleeper = new AbortController());
          await wait(delay, undefined, {
            signal: AbortSignal.any([signal, sleeper.signal]),
            ref: false,
          }).catch((error) => {
            if (!sleeper.signal.aborted) throw error;
          });
        }
        signal.throwIfAborted();
        // Coalesce bursts, including signals received during the previous HTTP refresh.
        if (this.pending) await wait(500, undefined, { signal, ref: false });
        signal.throwIfAborted();
        this.pending = false;
        const rows = await this.refresh(this.ids, signal);
        signal.throwIfAborted();
        this.ids = rows
          .filter((r) => !["completed", "failed", "unknown"].includes(r.status))
          .map((r) => r.task_id);
        delay = rows.some((r) => r.status === "unavailable")
          ? Math.min(delay * 2, 120000)
          : this.delay;
      } catch {
        if (signal.aborted) return;
        delay = Math.min(delay * 2, 120000);
      }
    }
  }
}
