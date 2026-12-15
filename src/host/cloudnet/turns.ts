/**
 * At most `most` at a time, the others in the order they came. For answers a
 * plugin decides the size of: many of them at once would take more memory
 * than the runner has, the kernel's for what waits unread included.
 */
export class Turns {
  private taken = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly most: number) {}

  /** Waits for a turn, with `waitMs` no longer than that (then null); what it gives ends it, once. */
  async take(): Promise<() => void>;
  async take(waitMs: number): Promise<(() => void) | null>;
  async take(waitMs?: number): Promise<(() => void) | null> {
    if (this.taken < this.most) this.taken++;
    else if (!(await this.next(waitMs))) return null;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.taken--;
    };
  }

  private next(waitMs: number | undefined): Promise<boolean> {
    return new Promise((resolve) => {
      const given = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const gaveUp = () => {
        this.waiting.splice(this.waiting.indexOf(given), 1);
        resolve(false);
      };
      const timer = waitMs === undefined ? undefined : setTimeout(gaveUp, waitMs);
      this.waiting.push(given);
    });
  }
}
