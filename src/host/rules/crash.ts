/**
 * The crash rule: how often a server may crash in a row before it is stopped.
 *
 * Pure, so the panel and a host acting on its own apply the same rule.
 */

/** Crashes in a row after which the server is stopped. */
export const CRASH_LOOP_LIMIT = 3;

/**
 * Two crashes belong to the same row if the second follows within this time.
 * Long enough for a large modpack to boot and fail again.
 */
export const CRASH_STREAK_GAP_MS = 15 * 60_000;

/** A row of crashes. Times are milliseconds since the epoch. */
export interface CrashStreak {
  count: number;
  firstAt: number;
  lastAt: number;
  lastExitCode: number;
  /** The row ended with the server being stopped. */
  halted?: boolean;
}

/**
 * The row after one more crash, and whether the server is to be stopped now.
 * A row that already ended with a stop, or whose last crash is too long ago,
 * is not continued.
 */
export function nextCrash(
  previous: CrashStreak | null | undefined,
  exit: { exitCode: number; at: number },
): { streak: CrashStreak; halt: boolean } {
  const inStreak =
    !!previous && !previous.halted && exit.at - previous.lastAt <= CRASH_STREAK_GAP_MS;

  const streak: CrashStreak = {
    count: inStreak ? previous.count + 1 : 1,
    firstAt: inStreak ? previous.firstAt : exit.at,
    lastAt: exit.at,
    lastExitCode: exit.exitCode,
  };
  return { streak, halt: streak.count >= CRASH_LOOP_LIMIT };
}
