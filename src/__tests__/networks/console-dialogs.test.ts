import { describe, it, expect } from "vitest";
import { TASK_SETUP_SUGGESTIONS, consoleNoteFor, dialogHintFor, opensTask } from "@/lib/networks/console-dialogs";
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
      "template create local:<name>/default <environment>",
      "version installtemplate local:<name>/default <software> <version>",
      "tasks task <name> set maxHeapMemory <amount>",
      "tasks task <name> set startPort <port>",
      "tasks task <proxy> set hostAddress public",
      "tasks task <name> set staticServices <enabled>",
      "tasks task <name> set javaCommand <executable>",
      "tasks task <name> add template <template>",
      "tasks task <name> set minServiceCount <amount>",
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
      expect(consoleNoteFor(command)).toEqual({ id: "create-many", suggestions: [] });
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

describe("a command that creates a task", () => {
  it.each([
    ["tasks create Proxy VELOCITY", "Proxy"],
    ["TASKS  Create  Bungee-1  bungeecord", "Bungee-1"],
    ["/tasks create Bedrock WATERDOG_PE", "Bedrock"],
    ['tasks create "Proxy" "VELOCITY"', "Proxy"],
  ])("%j, for a proxy, is followed by the command that lets players reach it", (command, name) => {
    expect(consoleNoteFor(command)).toEqual({ id: "proxy-task", suggestions: [`tasks task ${name} set hostAddress public`] });
  });

  it("for a server is followed by the template that takes players from a proxy", () => {
    expect(consoleNoteFor("tasks create Survival MINECRAFT_SERVER")).toEqual({
      id: "server-task",
      suggestions: ["template create local:Survival/default MINECRAFT_SERVER"],
    });
  });

  it.each([
    "tasks create", "tasks create Proxy", "tasks create Modded MODDED_MINECRAFT_SERVER", "tasks create Pocket NUKKIT",
    // No name CloudNet takes: nothing of it goes into a command.
    "tasks create Prö VELOCITY", "tasks create a/b VELOCITY", "tasks create <name> VELOCITY", "groups create Proxy VELOCITY", "tasks list",
  ])("%j has no note", (command) => {
    expect(consoleNoteFor(command)).toBeNull();
  });
});

describe("a command that installs a version", () => {
  it.each([
    "version installtemplate local:Lobby/default paper 1.21.8", "v it local:Lobby/default paper 1.21.8", "Version InstallTemplate x y z --force",
    "version installstatic Survival-1 paper 1.21.8", "v is Survival-1 paper 1.21.8",
  ])("%j is told to go on after its answer", (command) => {
    expect(consoleNoteFor(command)).toEqual({ id: "install-runs", suggestions: [] });
  });

  it.each(["version list paper", "v list", "version", "version installtemplate", "template create local:Lobby/default MINECRAFT_SERVER"])(
    "%j has no note",
    (command) => {
      expect(consoleNoteFor(command)).toBeNull();
    },
  );
});

describe("a command that gives a task an address others can reach", () => {
  const TASKS = [
    { name: "Proxy", kind: "proxy" },
    { name: "Proxy-EU", kind: "proxy" },
    { name: "Lobby", kind: "server" },
  ] as const;
  const back = (name: string) => [`tasks task ${name} unset hostAddress`];

  it.each([
    "tasks task Lobby set hostAddress public",
    "TASKS TASK Lobby SET HOSTADDRESS Public",
    '/tasks task "Lobby" set hostAddress "public"',
    "tasks task Lobby set hostAddress 203.0.113.5",
    "tasks task lobby set hostAddress public",
    // Several at once, the server among them: it alone is taken back.
    "tasks task * set hostAddress public",
    "tasks task *o* set hostAddress public",
    "tasks task L*y set hostAddress public",
  ])("%j, where a server is meant, is warned about and can be taken back", (command) => {
    expect(opensTask(command)).toBe(true);
    expect(consoleNoteFor(command, TASKS)).toEqual({ id: "public-server", suggestions: back("Lobby") });
  });

  it("that means many servers is taken back as it was given", () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ name: `Game${i}`, kind: "server" as const }));
    expect(consoleNoteFor("tasks task Game* set hostAddress public", many)).toEqual({ id: "public-server", suggestions: back("Game*") });
  });

  it.each(["tasks task Proxy set hostAddress public", "tasks task Proxy* set hostAddress public"])(
    "%j, for proxies alone, says from when on it holds",
    (command) => {
      expect(consoleNoteFor(command, TASKS)).toEqual({ id: "public-proxy", suggestions: [] });
    },
  );

  it.each([
    ["tasks task Arena set hostAddress public", "Arena"],
    // CloudNet reads a name as a regular expression; the panel does not run one that was typed.
    ["tasks task L.* set hostAddress public", "L.*"],
    ["tasks task (a+)+b set hostAddress public", null],
  ])("%j, of a task the panel does not know, says that only a proxy may have it", (command, name) => {
    expect(consoleNoteFor(command, TASKS)).toEqual({ id: "public-unknown", suggestions: name ? back(name) : [] });
    expect(consoleNoteFor(command)).toMatchObject({ id: "public-unknown" });
  });

  it.each([
    "tasks task Lobby set hostAddress 127.0.0.1", "tasks task Lobby set hostAddress 127.8.0.1", "tasks task Lobby set hostAddress ::1",
    "tasks task Lobby set hostAddress localhost", "tasks task Lobby set hostAddress", "tasks task Lobby unset hostAddress",
    "tasks task Lobby set startPort 25565", "tasks task Lobby", "groups group Lobby set hostAddress public",
  ])("%j opens nothing and has no note", (command) => {
    expect(opensTask(command)).toBe(false);
    expect(consoleNoteFor(command, TASKS)).toBeNull();
  });

  it("is matched in no time, however many stars are typed", () => {
    const stars = `tasks task ${"*a".repeat(400)} set hostAddress public`;
    const before = performance.now();
    consoleNoteFor(stars, [{ name: "a".repeat(128) + "b", kind: "server" }]);
    expect(performance.now() - before).toBeLessThan(200);
  });
});

describe("what a note suggests", () => {
  it("is a command the console takes, and no dialog", () => {
    const tasks = [{ name: "Lobby", kind: "server" }] as const;
    for (const command of ["tasks create P VELOCITY", "tasks create S MINECRAFT_SERVER", "tasks task Lobby set hostAddress public", "tasks task X set hostAddress public"]) {
      const suggestions = consoleNoteFor(command, tasks)!.suggestions;
      expect(suggestions).toHaveLength(1);
      expect(consoleCommandProblem(suggestions[0])).toBeNull();
      expect(dialogHintFor(suggestions[0])).toBeNull();
    }
  });
});
