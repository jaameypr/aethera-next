import "server-only";

import { randomUUID } from "node:crypto";
import type { MoveCleanup, MoveStep } from "@/lib/db/models/server-move";

/**
 * Timing and state of this process: how long a move waits for what, which
 * steps count as what, and which moves this process drives (see
 * server-move.service for the whole of a move).
 */

export const moveTiming = {
  /** How long a server may take to report running on the target. */
  startTimeoutMs: Number(process.env.AETHERA_MOVE_START_TIMEOUT_MS) || 10 * 60_000,
  startPollMs: 2_000,
  /** How often what waits for a host is tried again while one is away. */
  retryMs: 60_000,
  /** How often a move that waits for its turn looks again. */
  queuePollMs: 1_000,
  /** How long a move waits for changes to the server's files that began before its mark. */
  writesWaitMs: 10 * 60_000,
  /** How long an admin's give-up waits for a running try before it answers and ends the move after it. */
  giveUpWaitMs: 2_000,
};

export const ACTIVE = ["moving", "reverting", "confirming"] as const;

/** Before the switch: a failure leaves the server where it was. */
export const PRE_SWITCH: readonly MoveStep[] = ["queued", "marked", "stopping", "listing", "copying", "verifying", "backups"];

/** Steps in which a move holds a slot on its nodes (MOVES_PER_NODE). */
export const HOLDS_SLOT: readonly MoveStep[] = ["marked", "stopping", "listing", "copying", "verifying", "backups"];

/** Cleanups that keep the server marked: it must not be started meanwhile. */
export const HOLDS_MARK: readonly MoveCleanup[] = ["restartOnSource", "removeTargetContainer", "restoreAsideOnSource"];

declare global {
  var aetheraMoves:
    | {
        driver: string;
        driving: Map<string, Promise<void>>;
        watching: boolean;
        timer: ReturnType<typeof setTimeout> | null;
        settling: Promise<boolean> | null;
        /** The pass asked for while one runs: it starts once that one has ended. */
        settleNext?: Promise<boolean> | null;
        /** Who takes a slot next is decided one move at a time. */
        slots: Promise<unknown>;
        /** The moves an admin gives up in this process (giveUpMove), by the give-up's driver token. */
        givingUp?: Map<string, string>;
        /** Bytes of a move's copy that passed through this process so far (its folder's files, then its backups). */
        copied?: Map<string, number>;
        /** The movings back of a move's target backups that run in this process, by their claim's run id. */
        movingBack?: Set<string>;
        /** Per move, the end of the last turn at its cleanups (cleanupTurn). */
        cleanups?: Map<string, Promise<void>>;
      }
    | undefined;
}

export function moves(): NonNullable<typeof globalThis.aetheraMoves> {
  return (globalThis.aetheraMoves ??= {
    driver: randomUUID(),
    driving: new Map(),
    watching: false,
    timer: null,
    settling: null,
    settleNext: null,
    slots: Promise.resolve(),
  });
}

/**
 * The moves this process gives up now (giveUpMove), from before the give-up
 * takes the move until it has ended it: each with its give-up's driver token.
 */
export function givingUp(): Map<string, string> {
  return (moves().givingUp ??= new Map());
}

/**
 * The movings back of target backups that run in this process (by the run id
 * of their claim, targetBackupsMoving): a claim of this process that is not
 * among them is one whose release failed, and settleMoves releases it.
 */
export function movingBack(): Set<string> {
  return (moves().movingBack ??= new Set());
}

/** Bytes of each move's copy that passed through this process so far (stepCopy, stepBackups). */
export function copiedBytes(): Map<string, number> {
  return (moves().copied ??= new Map());
}

/**
 * The next turn at the cleanups a move owes: they are done (settleMoves) or
 * given up (giveUpWait) one after another, never both at once, and each reads
 * the move again in its turn. Call what it returns to end the turn. null: the
 * turns before did not end within `waitMs`, and this one is not taken.
 */
export async function cleanupTurn(moveId: string, waitMs?: number): Promise<(() => void) | null> {
  const turns = (moves().cleanups ??= new Map());
  const before = turns.get(moveId) ?? Promise.resolve();
  let end!: () => void;
  const mine = new Promise<void>((resolve) => (end = resolve));
  const after = before.then(() => mine);
  turns.set(moveId, after);
  void after.then(() => {
    if (turns.get(moveId) === after) turns.delete(moveId);
  });
  if (waitMs === undefined) {
    await before;
    return end;
  }
  if (await Promise.race([before.then(() => true), sleep(waitMs).then(() => false)])) return end;
  end();
  return null;
}

/** For tests: until the move this process drives now has stopped (at once if none). */
export function movesDriven(moveId: string): Promise<void> {
  return moves().driving.get(moveId) ?? Promise.resolve();
}

/** For tests: as after a restart of the panel, the moves this process drove are another's. */
export function forgetMoveDriver(): void {
  const s = moves();
  s.driver = randomUUID();
  s.driving.clear();
  s.givingUp?.clear();
  s.copied?.clear();
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
