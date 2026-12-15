import { PUBLIC_ADDRESS_NAME, consoleWords, splitCommand } from "@/host/protocol/cloudnet";
import type { NetworkTaskState } from "./state-types";

/**
 * Commands the node console answers itself (#57): those that start a dialog
 * on the node's own console, or end CloudNet. They are never sent; the page
 * shows a hint instead, with commands to insert where there are any. Through
 * REST CloudNet refuses them all at once (a real 4.0.0-RC17 hangs on none),
 * with a text that does not say what to do.
 */
export type DialogHintId = "tasks-setup" | "shutdown" | "confirm";

export interface DialogHint {
  id: DialogHintId;
  /** Commands the page offers to put into its input. It never sends them by itself. */
  suggestions: readonly string[];
}

/**
 * What `tasks setup` asks for, as single commands (from CloudNet's own help),
 * in an order that works: the template is created before a version goes into
 * it, as only its creation puts CloudNet's own files there, and the services
 * start last. The address is the proxy's alone (publicNote).
 */
export const TASK_SETUP_SUGGESTIONS: readonly string[] = Object.freeze([
  "tasks create <name> <environment>",
  "template create local:<name>/default <environment>",
  "version installtemplate local:<name>/default <software> <version>",
  "tasks task <name> set maxHeapMemory <amount>",
  "tasks task <name> set startPort <port>",
  `tasks task <proxy> set hostAddress ${PUBLIC_ADDRESS_NAME}`,
  "tasks task <name> set staticServices <enabled>",
  "tasks task <name> set javaCommand <executable>",
  "tasks task <name> add template <template>",
  "tasks task <name> set minServiceCount <amount>",
]);

/** The first words of a dialog command, and its hint. CloudNet has no `task`, but who types it means `tasks`. */
const DIALOGS: ReadonlyArray<readonly [readonly string[], DialogHintId]> = [
  [["tasks", "setup"], "tasks-setup"],
  [["task", "setup"], "tasks-setup"],
  [["exit"], "shutdown"],
  [["stop"], "shutdown"],
  [["shutdown"], "shutdown"],
  [["cluster", "shutdown"], "shutdown"],
  [["clu", "shutdown"], "shutdown"],
  [["confirm"], "confirm"],
];

/** The hint for a dialog command, whatever its case and what follows it; null for any other command. */
export function dialogHintFor(command: string): DialogHint | null {
  const words = consoleWords(command);
  const found = DIALOGS.find(([first]) => first.every((word, i) => words[i] === word));
  if (!found) return null;
  return { id: found[1], suggestions: found[1] === "tasks-setup" ? TASK_SETUP_SUGGESTIONS : [] };
}

/** What the page says under the answer of a command that was sent. */
export type ConsoleNoteId =
  | "create-many"
  | "proxy-task"
  | "server-task"
  | "install-runs"
  | "public-proxy"
  | "public-server"
  | "public-unknown";

export interface ConsoleNote {
  id: ConsoleNoteId;
  /** Commands the page offers to put into its input, as for a hint. */
  suggestions: readonly string[];
}

/** What is known of a network's tasks: enough to tell a proxy from a server. */
export type KnownTask = Pick<NetworkTaskState, "name" | "kind">;

/** From this many services on, CloudNet shows its progress on the node's console, where it may fail. */
const PROGRESS_FROM = 10;

/** The software that takes players in, by CloudNet's names for it, in lower case. */
const PROXIES = new Set(["bungeecord", "velocity", "waterdog_pe"]);
/** A task's name by CloudNet's own pattern; in `tasks task <name>` a star stands for anything. */
const TASK_NAME = /^[A-Za-z0-9._*-]{1,128}$/;
/** Servers a warning names one by one, at most. */
const NAMED_MAX = 5;

const noteOf = (id: ConsoleNoteId, ...suggestions: string[]): ConsoleNote => ({ id, suggestions });

/** A word without the quotes CloudNet takes around one. */
const bare = (word: string | undefined) => (word ?? "").replace(/^"(.*)"$/, "$1");

/**
 * A note for a command that works, but whose answer misleads or leaves out
 * what comes next. `tasks` is what the panel knows of the network's tasks;
 * only a command that opensTask needs it.
 *
 *   - `create by <task> <n>` with n from 10 on makes the services, but never
 *     says that it is done, and CloudNet's progress display may leave an
 *     error in the log;
 *   - `tasks create` makes a proxy that nobody can reach, as the node is on
 *     127.0.0.1 for good, and a server that turns away who comes from a
 *     proxy, as its template is not there yet;
 *   - `version installtemplate` answers before its download has begun;
 *   - a hostAddress others can reach is for a proxy alone (publicNote).
 */
export function consoleNoteFor(command: string, tasks: readonly KnownTask[] = []): ConsoleNote | null {
  const words = consoleWords(command);
  const [root, verb, third] = words;
  if (root === "create" && verb === "by") {
    const count = words[3] ?? "";
    return /^\d+$/.test(count) && Number(count) >= PROGRESS_FROM ? noteOf("create-many") : null;
  }
  if (root === "tasks" && verb === "create") {
    const name = bare(splitCommand(command)[2]);
    if (!TASK_NAME.test(name)) return null;
    const environment = bare(words[3]);
    if (PROXIES.has(environment)) return noteOf("proxy-task", `tasks task ${name} set hostAddress ${PUBLIC_ADDRESS_NAME}`);
    return environment === "minecraft_server"
      ? noteOf("server-task", `template create local:${name}/default MINECRAFT_SERVER`)
      : null;
  }
  if (root === "version" || root === "v") {
    const installs = ["installtemplate", "it", "installstatic", "is"].includes(verb ?? "");
    return installs && third !== undefined ? noteOf("install-runs") : null;
  }
  return opensTask(command) ? publicNote(bare(splitCommand(command)[2]), tasks) : null;
}

/** Whether the command gives a task's services an address beyond the node itself: `tasks task <name> set hostAddress <address>`. */
export function opensTask(command: string): boolean {
  const [root, task, , set, field, address] = consoleWords(command);
  if (root !== "tasks" || task !== "task" || set !== "set" || field !== "hostaddress" || address === undefined) return false;
  return !/^(localhost|::1|127\..*)$/.test(bare(address));
}

/**
 * A server behind a proxy believes the proxy who a player is. Whoever reaches
 * the server itself can be anybody, its operator too, so such an address is a
 * proxy's alone. Where the panel knows that a server is meant it says so, and
 * where it does not know the task it says the rule.
 */
function publicNote(typed: string, tasks: readonly KnownTask[]): ConsoleNote {
  const back = (name: string) => `tasks task ${name} unset hostAddress`;
  if (!TASK_NAME.test(typed)) return noteOf("public-unknown");
  const meant = tasks.filter((task) => stands(typed, task.name));
  const servers = meant.filter((task) => task.kind === "server").map((task) => task.name);
  if (servers.length > 0) return noteOf("public-server", ...(servers.length > NAMED_MAX ? [typed] : servers).map(back));
  return meant.length > 0 ? noteOf("public-proxy") : noteOf("public-unknown", back(typed));
}

/**
 * Whether `typed` stands for the task `name`, a star for anything. CloudNet
 * takes the whole word for a regular expression; a typed one is never run
 * here, so any other sign in it stands for itself. Case does not count:
 * stricter than CloudNet.
 */
function stands(typed: string, name: string): boolean {
  const parts = typed.toLowerCase().split("*");
  const text = name.toLowerCase();
  if (parts.length === 1) return text === parts[0];
  const [first, last] = [parts[0], parts[parts.length - 1]];
  if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) return false;
  let at = first.length;
  const end = text.length - last.length;
  for (const part of parts.slice(1, -1)) {
    const found = text.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}
