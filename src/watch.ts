import { setTimeout as wait } from "node:timers/promises";
type State = { task_id: string; status: string };
export class TaskWatch {
  private controller?: AbortController;
  private ids: string[] = [];
  constructor(
    private refresh: (ids: string[], signal: AbortSignal) => Promise<State[]>,
    private delay = 15000,
  ) {}
  replace(ids: string[]) {
    this.controller?.abort();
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
        await wait(delay, undefined, { signal, ref: false });
        signal.throwIfAborted();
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
