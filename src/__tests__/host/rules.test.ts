import { describe, it, expect } from "vitest";
import {
  CRASH_LOOP_LIMIT,
  CRASH_STREAK_GAP_MS,
  nextCrash,
  type CrashStreak,
} from "@/host/rules/crash";
import { HOST_BOOT_WINDOW_SECONDS, hostJustBooted } from "@/host/rules/boot";

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

describe("the crash rule", () => {
  it("stops a server at the third crash in a row", () => {
    expect(CRASH_LOOP_LIMIT).toBe(3);
    expect(CRASH_STREAK_GAP_MS).toBe(15 * 60_000);
  });

  it("counts a first crash as one and lets Docker restart the server", () => {
    expect(nextCrash(null, { exitCode: 1, at: T0 })).toEqual({
      streak: { count: 1, firstAt: T0, lastAt: T0, lastExitCode: 1 },
      halt: false,
    });
    expect(nextCrash(undefined, { exitCode: 137, at: T0 }).streak.count).toBe(1);
  });

  it("continues the row when the next crash follows within the gap", () => {
    const first: CrashStreak = { count: 1, firstAt: T0, lastAt: T0, lastExitCode: 1 };

    expect(nextCrash(first, { exitCode: 2, at: T0 + CRASH_STREAK_GAP_MS })).toEqual({
      streak: { count: 2, firstAt: T0, lastAt: T0 + CRASH_STREAK_GAP_MS, lastExitCode: 2 },
      halt: false,
    });
  });

  it("starts a new row when the gap has passed", () => {
    const first: CrashStreak = { count: 2, firstAt: T0, lastAt: T0, lastExitCode: 1 };
    const at = T0 + CRASH_STREAK_GAP_MS + 1;

    expect(nextCrash(first, { exitCode: 1, at })).toEqual({
      streak: { count: 1, firstAt: at, lastAt: at, lastExitCode: 1 },
      halt: false,
    });
  });

  it("says stop at the third crash of a row", () => {
    const two: CrashStreak = { count: 2, firstAt: T0, lastAt: T0 + 60_000, lastExitCode: 1 };

    expect(nextCrash(two, { exitCode: 1, at: T0 + 120_000 })).toEqual({
      streak: { count: 3, firstAt: T0, lastAt: T0 + 120_000, lastExitCode: 1 },
      halt: true,
    });
  });

  it("starts a new row after a row that ended with a stop", () => {
    const halted: CrashStreak = {
      count: 3,
      firstAt: T0,
      lastAt: T0,
      lastExitCode: 1,
      halted: true,
    };

    expect(nextCrash(halted, { exitCode: 1, at: T0 + 1_000 })).toEqual({
      streak: { count: 1, firstAt: T0 + 1_000, lastAt: T0 + 1_000, lastExitCode: 1 },
      halt: false,
    });
  });
});

describe("a host that has just booted", () => {
  it("is one that came up no more than ten minutes ago", () => {
    expect(HOST_BOOT_WINDOW_SECONDS).toBe(600);
    expect(hostJustBooted(0)).toBe(true);
    expect(hostJustBooted(600)).toBe(true);
    expect(hostJustBooted(601)).toBe(false);
  });
});
