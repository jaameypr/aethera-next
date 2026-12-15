import { consoleWords } from "@/host/protocol/cloudnet";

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

/** What `tasks setup` asks for, as single commands (from CloudNet's own `help tasks`). */
export const TASK_SETUP_SUGGESTIONS: readonly string[] = Object.freeze([
  "tasks create <name> <environment>",
  "tasks task <name> set maxHeapMemory <amount>",
  "tasks task <name> set minServiceCount <amount>",
  "tasks task <name> set startPort <port>",
  "tasks task <name> add template <template>",
  "tasks task <name> set javaCommand <executable>",
  "tasks task <name> set staticServices <enabled>",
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
export type ConsoleNoteId = "create-many";

/** From this many services on, CloudNet shows its progress on the node's console, where it may fail. */
const PROGRESS_FROM = 10;

/**
 * A note for a command that works, but whose answer misleads: `create by
 * <task> <n>` with n from 10 on makes the services, but never says that it
 * is done, and CloudNet's progress display may leave an error in the log.
 */
export function consoleNoteFor(command: string): ConsoleNoteId | null {
  const [root, by, , count] = consoleWords(command);
  return root === "create" && by === "by" && /^\d+$/.test(count ?? "") && Number(count) >= PROGRESS_FROM ? "create-many" : null;
}
