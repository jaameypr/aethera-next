/**
 * What the event listener remembers of a stop request ("kill") or an
 * out-of-memory kill until the exit that follows: per host and container,
 * for `ttlMs` only, and at most `perHost` containers per host (the oldest
 * go first). A node that reports a flood of them fills only its own part,
 * and that part stays small.
 */
export class RecentSignals {
  private readonly byHost = new Map<string, Map<string, number>>();

  constructor(private readonly options: { ttlMs: number; perHost: number }) {}

  note(hostId: string, containerId: string, now: number): void {
    let host = this.byHost.get(hostId);
    if (!host) this.byHost.set(hostId, (host = new Map()));
    // Newest last, so the oldest are at the front.
    host.delete(containerId);
    this.sweep(host, now);
    while (host.size >= this.options.perHost) {
      const oldest = host.keys().next().value;
      if (oldest === undefined) break;
      host.delete(oldest);
    }
    host.set(containerId, now);
  }

  /** Reads and forgets the moment; true if there was one and it is recent. */
  take(hostId: string, containerId: string, now: number): boolean {
    const host = this.byHost.get(hostId);
    const at = host?.get(containerId);
    if (!host || at === undefined) return false;
    host.delete(containerId);
    if (host.size === 0) this.byHost.delete(hostId);
    return now - at <= this.options.ttlMs;
  }

  /** How many are remembered, of one host or of all. */
  size(hostId?: string): number {
    if (hostId !== undefined) return this.byHost.get(hostId)?.size ?? 0;
    let total = 0;
    for (const host of this.byHost.values()) total += host.size;
    return total;
  }

  private sweep(host: Map<string, number>, now: number): void {
    for (const [id, at] of host) {
      if (now - at <= this.options.ttlMs) break;
      host.delete(id);
    }
  }
}
