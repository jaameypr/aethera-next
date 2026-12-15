import { describe, it, expect } from "vitest";
import { TASK_SETUP_SUGGESTIONS, consoleNoteFor, dialogHintFor } from "@/lib/networks/console-dialogs";
import { consoleCommandProblem } from "@/host/protocol/cloudnet";

// The commands that ask questions on the node's own console, or that the
// panel has a button for: they get a hint and are never sent. The #57 spike
// recorded which ones these are on a real CloudNet.

describe("a dialog command", () => {
  it.each(["tasks setup", "  /Tasks   SETUP ", "tasks setup now", "TASKS\u2003setup", "ta\u017Fks \u017Fetup", "task setup"])(
    "%j gets the single commands that make a task",
    (command) => {
      expect(dialogHintFor(command)).toEqual({ id: "tasks-setup", suggestions: TASK_SETUP_SUGGESTIONS });
    },
  );

  it.each([
    "exit", "stop", "shutdown", "cluster shutdown", "clu shutdown", "exit --confirm", "EXIT", "/stop", "Cluster  Shutdown now",
  ])("%j gets the way to restart CloudNet, and nothing to insert", (command) => {
    expect(dialogHintFor(command)).toEqual({ id: "shutdown", suggestions: [] });
  });

  it.each(["confirm", "Confirm x"])("%j is told that nothing waits for it", (command) => {
    expect(dialogHintFor(command)).toEqual({ id: "confirm", suggestions: [] });
  });

  it.each([
    "tasks list", "stopwatch", "tasks task stop set x 1", "tasks", "cluster", "cluster list", "tasks task setup", "help exit",
    "service Lobby-1 stop", "create by Lobby 10", "tasks setups", "", "   ",
  ])("%j is none", (command) => {
    expect(dialogHintFor(command)).toBeNull();
  });

  it("suggests commands CloudNet has (help tasks), each one line the console takes", () => {
    expect([...TASK_SETUP_SUGGESTIONS]).toEqual([
      "tasks create <name> <environment>",
      "tasks task <name> set maxHeapMemory <amount>",
      "tasks task <name> set minServiceCount <amount>",
      "tasks task <name> set startPort <port>",
      "tasks task <name> add template <template>",
      "tasks task <name> set javaCommand <executable>",
      "tasks task <name> set staticServices <enabled>",
    ]);
    for (const one of TASK_SETUP_SUGGESTIONS) {
      expect(consoleCommandProblem(one)).toBeNull();
      expect(dialogHintFor(one)).toBeNull();
    }
  });
});

describe("a command that makes many services", () => {
  it.each(["create by Lobby 10", "create by Lobby 25 --start", "CREATE BY Lobby 010", "/create by Lobby 11"])(
    "%j is sent, with a note that CloudNet's progress display may fail",
    (command) => {
      expect(consoleNoteFor(command)).toBe("create-many");
      expect(dialogHintFor(command)).toBeNull();
    },
  );

  it.each(["create by Lobby 9", "create by Lobby 1 --start", "create by Lobby", "create by 10 2", "create by Lobby x", "create by Lobby 10x", "tasks list"])(
    "%j has no note",
    (command) => {
      expect(consoleNoteFor(command)).toBeNull();
    },
  );
});
