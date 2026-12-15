/**
 * At most `most` at a time, the others in the order they came. For answers a
 * plugin decides the size of: many of them at once would take more memory
 * than the runner has, the kernel's for what waits unread included.
 */
export class Turns {
  private taken = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly most: number) {}

  /** Waits for a turn; what it gives ends it, once. */
  async take(): Promise<() => void> {
    if (this.taken < this.most) this.taken++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.taken--;
    };
  }
}
