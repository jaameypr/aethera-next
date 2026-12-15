import type { BackupJournal } from "./journal";
import type { ServiceControl } from "./control";
import { pause } from "./pause";

/**
 * Saving, switched off on a running server while its files are read, and on
 * again whatever happens: a server that does not save loses its world with
 * its next crash.
 *
 * That saving is off is noted on disk before the server is told, and taken
 * out once it was told that it is on again. So a backup that fails, a panel
 * that goes away and a runner that is killed all end the same way: what is
 * still noted is made good, at once or when the runner starts, and tried
 * until CloudNet takes it or that run of the service is over (a server
 * starts with saving on).
 */

/** How long the server may take to write its world before the backup goes on without its word. */
export const FLUSH_MAX_MS = 3 * 60_000;

export interface SavingTiming {
  flushMs: number;
  /** Between two looks whether the server said so. */
  lookMs: number;
  /** Between two reads of its last lines, where they cannot be followed: CloudNet's API has one thread. */
  pollMs: number;
  /** The pauses before telling it again; the last one repeats. */
  retryMs: number[];
}

const TIMING: SavingTiming = { flushMs: FLUSH_MAX_MS, lookMs: 250, pollMs: 1500, retryMs: [2_000, 5_000, 15_000, 30_000, 60_000] };

/**
 * What only a logger writes in front of a server's own line: the time, the
 * thread, the level, and CloudNet's own time and level once more. So no chat
 * line is taken for the server's word: it has a name in front.
 */
const LOGGED =
  /^\[\d{2}:\d{2}:\d{2}[^[\]]*\](?: ?\[[^[\]]*\/[A-Z]+\])?(?: ?\[[^[\]]*\])?: (?:\[[^[\]]*\d{2}:\d{2}:\d{2}[^[\]]*\] [A-Z]+ ?: )?(.*)$/;

/** The line as the server wrote it; null for one that has something else in front. */
export function serversWord(line: string): string | null {
  // Colours, should a server write some.
  return LOGGED.exec(line.replace(/\u001b\[[0-9;]*m/g, "").trim())?.[1] ?? null;
}

/**
 * Listens for the end of our own save: "Saved the game" only counts after a
 * "Saving the game", so one that was under way before is not taken for it.
 * Before 1.13 the two were "Saving..." and "Saved the world".
 */
export class SavedListener {
  private begun = false;
  done = false;

  take(line: string): void {
    const word = serversWord(line);
    if (word === null) return;
    if (/^(Saving the game \(this may take a moment!\)|Saving\.\.\.)$/.test(word)) this.begun = true;
    else if (this.begun && /^Saved the (game|world)\.?$/.test(word)) this.done = true;
  }
}

/** The lines of `after` that were not in `before`, of a log that forgets its oldest lines. */
export function newLines(before: readonly string[], after: readonly string[]): string[] {
  for (let from = 0; from < before.length; from++) {
    const kept = before.length - from;
    if (kept <= after.length && before.slice(from).every((line, i) => line === after[i])) return after.slice(kept);
  }
  return [...after];
}

export class Saving {
  private readonly timing: SavingTiming;
  /** Services whose files are being read: told again only once that is over. */
  private readonly held = new Set<string>();
  private readonly retrying = new Set<string>();

  constructor(
    private readonly d: {
      control: Pick<ServiceControl, "facts" | "command" | "logLines" | "follow">;
      journal: BackupJournal;
      log: (line: string) => void;
      signal?: AbortSignal;
      timing?: Partial<SavingTiming>;
    },
  ) {
    this.timing = { ...TIMING, ...d.timing };
  }

  /**
   * Switches saving off and has the server write everything. True once it
   * said so; false when it did not within its time.
   */
  async off(service: string, uniqueId: string): Promise<boolean> {
    const { control, journal, signal } = this.d;
    this.held.add(service);
    await journal.change((j) => {
      j.saving[service] = { uniqueId, since: Date.now() };
    });
    const listener = new SavedListener();
    // Every line as it comes: the last ones CloudNet keeps may be pushed out by a long one (a thread dump).
    const live = await control.follow(service, (line) => listener.take(line)).catch(() => null);
    try {
      await control.command(service, "save-off");
      let seen = await control.logLines(service);
      await control.command(service, "save-all flush");
      const until = Date.now() + this.timing.flushMs;
      for (let next = Date.now() + this.timing.pollMs; Date.now() < until && !signal?.aborted; ) {
        await pause(this.timing.lookMs, signal);
        if (listener.done) return true;
        if ((live && !live.ended) || Date.now() < next) continue;
        next = Date.now() + this.timing.pollMs;
        const now = await control.logLines(service).catch(() => null);
        if (!now) continue;
        for (const line of newLines(seen, now)) listener.take(line);
        seen = now;
      }
      return listener.done;
    } finally {
      live?.close();
    }
  }

  /** The files were read, or could not be: saving goes on again. Returns once it was tried for the first time. */
  async on(service: string): Promise<void> {
    this.held.delete(service);
    if (!(await this.tell(service))) void this.retry(service);
  }

  /** Makes good what is still noted from before this runner started. */
  recover(): void {
    for (const service of Object.keys(this.d.journal.now.saving)) void this.retry(service, true);
  }

  private async retry(service: string, atOnce = false): Promise<void> {
    if (this.retrying.has(service)) return;
    this.retrying.add(service);
    try {
      for (let tries = 0; !this.d.signal?.aborted; tries++) {
        if (tries > 0 || !atOnce) await pause(this.timing.retryMs[Math.min(tries, this.timing.retryMs.length - 1)], this.d.signal);
        // Another backup of it began meanwhile: that one switches it on at its end.
        if (this.held.has(service) || this.d.signal?.aborted) return;
        if (await this.tell(service)) return;
      }
    } finally {
      this.retrying.delete(service);
    }
  }

  /** Whether saving is on now as far as can be known, or there is nothing left that would save. */
  private async tell(service: string): Promise<boolean> {
    const { control, journal, log } = this.d;
    const noted = journal.now.saving[service];
    if (!noted) return true;
    try {
      const facts = await control.facts(service);
      // Another run of it has started since, with saving on.
      if (facts?.running && facts.uniqueId === noted.uniqueId) await control.command(service, "save-on");
      await journal.change((j) => {
        if (j.saving[service]?.since === noted.since) delete j.saving[service];
      });
      return true;
    } catch (err) {
      log(`Saving could not be switched on again for ${service}, it is tried again: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
}
