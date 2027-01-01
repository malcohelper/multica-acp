export type Grant = {
  thread: string;
  agent: string;
  label: string;
  step: "execute" | "share";
  chat?: string;
};

export class Grants {
  private items = new Map<string, { grant: Grant; expires: number | null }>();
  constructor(private readonly now: () => number = Date.now) {}
  private key(g: Grant) {
    return JSON.stringify([g.thread, g.agent, g.label, g.step, g.chat]);
  }
  private prune() {
    const now = this.now();
    for (const [key, item] of this.items)
      if (item.expires !== null && item.expires <= now) this.items.delete(key);
  }
  remember(g: Grant, decision: string) {
    this.prune();
    const minutes =
      decision === "allow_15m" ? 15 : decision === "allow_1h" ? 60 : null;
    if (minutes === null && decision !== "allow_thread")
      throw Error("Invalid grant duration");
    this.items.set(this.key(g), {
      grant: g,
      expires: minutes === null ? null : this.now() + minutes * 60000,
    });
  }
  has(g: Grant) {
    this.prune();
    return this.items.has(this.key(g));
  }
  list(thread: string, revoke?: Grant["step"] | "all") {
    this.prune();
    const permissions = [];
    for (const [key, { grant, expires }] of this.items) {
      if (grant.thread !== thread) continue;
      if (revoke === "all" || revoke === grant.step) this.items.delete(key);
      else
        permissions.push({
          ...grant,
          expires_at: expires === null ? null : new Date(expires).toISOString(),
        });
    }
    return permissions;
  }
}
