// SQLite holds delivery positions. Keep a bounded, short-lived text prefix
// in this process only. Missing entries fall back to rebuilding from HTTP.
export class PrefixCache {
  private rows = new Map<
    string,
    { scope: string; seq: number; text: string; timer: NodeJS.Timeout }
  >();

  take(session: string, scope: string, seq: number) {
    const row = this.rows.get(session);
    if (!row || row.scope !== scope || row.seq !== seq) return;
    this.clear(session);
    return row.text;
  }

  save(session: string, scope: string, seq: number, text: string) {
    this.clear(session);
    if (seq < 0 || Buffer.byteLength(text) > 131072) return;
    if (this.rows.size >= 8) this.clear(this.rows.keys().next().value!);
    const timer = setTimeout(() => this.clear(session), 600000);
    timer.unref();
    this.rows.set(session, { scope, seq, text, timer });
  }

  clear(session: string) {
    clearTimeout(this.rows.get(session)?.timer);
    this.rows.delete(session);
  }
}

// Never hold a transaction across an ACP notification. A graceful Stop
// flushes the tail, while a crash may replay up to 19 acknowledged events.
export function cursorBatch(write: (seq: number) => void) {
  let last = -1,
    count = 0;
  const flush = () => {
    if (!count) return;
    write(last);
    count = 0;
  };
  return {
    flush,
    advance(seq: number) {
      if (seq <= last) return;
      last = seq;
      if (++count === 20) flush();
    },
  };
}
