/**
 * Server hardening (AETHERA_SERVER_HARDENING) and the one thing it does not go
 * with: the itzg image's autopause (ENABLE_AUTOPAUSE). Shared by the host,
 * which applies both when it makes a server's container (local/hardening.ts,
 * local/containers.ts), and by the panel, which refuses a server's env, its
 * create and its start before a host is asked (lib/servers/hardening.ts).
 *
 * The panel reads the setting from its own environment for the servers on its
 * machine; a node's runner from its own, for the servers on that node. Both
 * read it with serverHardening() here, the same way.
 */

export const HARDENING_ENV = "AETHERA_SERVER_HARDENING";

const ON = new Set(["true", "1", "on", "yes", "enabled", "enable"]);
const OFF = new Set(["false", "0", "off", "no", "disabled", "disable"]);

/**
 * What AETHERA_SERVER_HARDENING says. Unset or empty: off, so that an
 * installation from before it was the default keeps what it had; the
 * installers write it out (on, unless the owner says off). A word it does not
 * know counts as on: a typo must not turn the servers' hardening off.
 */
export function readHardening(value: string | undefined): { on: boolean; known: boolean } {
  const word = (value ?? "").trim().toLowerCase();
  if (word === "") return { on: false, known: true };
  if (ON.has(word)) return { on: true, known: true };
  if (OFF.has(word)) return { on: false, known: true };
  return { on: true, known: false };
}

/** Whether servers' containers are made hardened, by the program's own environment (see readHardening). */
export function serverHardening(env: Record<string, string | undefined> = process.env): boolean {
  return readHardening(env[HARDENING_ENV]).on;
}

/**
 * What the panel and a runner say of the setting when they start: one line
 * with the setting in effect and the value it was read from, and a warning
 * when that value is not there (off) or not a word it knows (taken as on), so
 * that the admin sees which one is in effect and why.
 */
export function hardeningStartLog(value: string | undefined): { line: string; warning: string | null } {
  const read = readHardening(value);
  const state = read.on ? "on" : "off";
  if ((value ?? "").trim() === "") {
    return {
      line: `Server hardening: ${state} (${HARDENING_ENV} unset)`,
      warning: `${HARDENING_ENV} is unset: off. Set it to true to make the servers' containers hardened, or to false to say off.`,
    };
  }
  return {
    line: `Server hardening: ${state} (${HARDENING_ENV}=${value})`,
    warning: read.known
      ? null
      : `${HARDENING_ENV}=${value} is not a word it knows: taken as on. Use true or false.`,
  };
}

/**
 * The most processes and threads a hardened server's container may have
 * (Docker's PidsLimit): a fork bomb in a plugin stops there instead of using
 * up the host's. Every Java thread counts. A large modpack on a machine with
 * many cores runs some hundreds to a thousand or so (the JVM's GC and
 * compiler threads, Netty's, the game's workers, mods' own pools), so the
 * default leaves room for several times that. The host reads it from its own
 * environment, as AETHERA_SERVER_HARDENING: the panel for its machine, a
 * runner for its node.
 */
export const PIDS_LIMIT_ENV = "AETHERA_SERVER_PIDS_LIMIT";
export const DEFAULT_PIDS_LIMIT = 4096;
/** Below this a server cannot even start on a machine with many cores. */
const PIDS_LIMIT_MIN = 256;
/** Linux's own most (pid_max on 64-bit). */
const PIDS_LIMIT_MAX = 4_194_304;

/**
 * What AETHERA_SERVER_PIDS_LIMIT says: a whole number from 256 to 4194304.
 * Unset or empty: the default. Anything else is not taken and counts as the
 * default, never as no limit.
 */
export function readPidsLimit(value: string | undefined): { limit: number; known: boolean } {
  const text = (value ?? "").trim();
  if (text === "") return { limit: DEFAULT_PIDS_LIMIT, known: true };
  if (/^\d{1,7}$/.test(text)) {
    const limit = Number(text);
    if (limit >= PIDS_LIMIT_MIN && limit <= PIDS_LIMIT_MAX) return { limit, known: true };
  }
  return { limit: DEFAULT_PIDS_LIMIT, known: false };
}

/** The pids limit of a hardened server's container, by the program's own environment (see readPidsLimit). */
export function serverPidsLimit(env: Record<string, string | undefined> = process.env): number {
  return readPidsLimit(env[PIDS_LIMIT_ENV]).limit;
}

/** What the panel and a runner warn of when they start: a value of AETHERA_SERVER_PIDS_LIMIT they do not take. */
export function pidsLimitStartWarning(value: string | undefined): string | null {
  if (readPidsLimit(value).known) return null;
  return `${PIDS_LIMIT_ENV}=${value} is not a whole number from ${PIDS_LIMIT_MIN} to ${PIDS_LIMIT_MAX}: ${DEFAULT_PIDS_LIMIT} is used.`;
}

/** The image's switch for its autopause. Its knockd cannot start in a hardened container. */
export const AUTOPAUSE_KEY = "ENABLE_AUTOPAUSE";

/** What the image takes as true (its start-utils isTrue: the value in lower case, one of these). */
const IMAGE_TRUE = new Set(["true", "yes", "on", "1"]);

/**
 * Whether an env turns the image's autopause on: ENABLE_AUTOPAUSE with a value
 * the image takes as true. Also with spaces around it, which the image would
 * not take: such a value is refused rather than left to chance. Takes an env
 * as an object, or as Docker lists it ("NAME=value" each, the last one wins).
 */
export function enablesAutopause(env: Record<string, unknown> | readonly string[] | null | undefined): boolean {
  if (!env) return false;
  let value: unknown;
  if (Array.isArray(env)) {
    for (const entry of env as readonly string[]) {
      if (typeof entry === "string" && entry.startsWith(`${AUTOPAUSE_KEY}=`)) value = entry.slice(AUTOPAUSE_KEY.length + 1);
    }
  } else if (env instanceof Map) {
    value = env.get(AUTOPAUSE_KEY);
  } else {
    value = Object.hasOwn(env, AUTOPAUSE_KEY) ? (env as Record<string, unknown>)[AUTOPAUSE_KEY] : undefined;
  }
  return value !== undefined && value !== null && IMAGE_TRUE.has(String(value).trim().toLowerCase());
}

/** The code a refusal of autopause on a hardened host has, wherever the panel says it. */
export const AUTOPAUSE_HARDENED = "AUTOPAUSE_HARDENED";

/**
 * How a host and the panel say it. A host's refusal reaches the panel as this
 * text only: the panel knows it by it (and says it in the user's language).
 */
export const AUTOPAUSE_HARDENED_TEXT =
  "Server hardening is on for this server's host, and the image's autopause (ENABLE_AUTOPAUSE) does not work with it: remove ENABLE_AUTOPAUSE from the server's environment to start it";

/** The label a host gives a container it made hardened: the panel makes a container without it anew on a hardened host. */
export const HARDENED_LABEL = "aethera.hardened";
