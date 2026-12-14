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
