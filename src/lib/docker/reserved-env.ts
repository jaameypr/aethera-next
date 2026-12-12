import { HttpError } from "@/lib/api/errors";

/**
 * The user the game runs as, given to itzg's start after the user's own env.
 * The start runs as root and then drops to UID:GID: with UID or GID 0 it stays
 * root, with SKIP_SUDO it never drops, and with SKIP_CHOWN_DATA it does not
 * give /data to the game's user. These are the panel's. They are the image's
 * own defaults (its Dockerfile sets UID and GID to 1000).
 */
export const GAME_USER_ENV: Readonly<Record<string, string>> = {
  UID: "1000",
  GID: "1000",
  SKIP_SUDO: "false",
  SKIP_CHOWN_DATA: "false",
};

/**
 * Keys of a server's env that are the panel's alone. itzg's start runs as
 * root before it drops to the game's user, and a server's folder is the
 * tenant's to upload into: through these a server's env would run the
 * tenant's code as root. The dynamic loader reads LD_* (LD_PRELOAD,
 * LD_LIBRARY_PATH, LD_AUDIT, ...). Bash reads BASH_ENV, ENV, SHELLOPTS,
 * BASHOPTS, PS4 and IFS, and takes BASH_FUNC_* as functions. The start finds
 * its commands on PATH, and HOME names where it removes a file. The game's
 * user (GAME_USER_ENV) is pinned by the panel. Matched as env is matched:
 * case-sensitively.
 */
const RESERVED_KEYS = new Set([
  "BASH_ENV",
  "ENV",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "IFS",
  "PATH",
  "HOME",
  ...Object.keys(GAME_USER_ENV),
]);
const RESERVED_PREFIXES = ["LD_", "BASH_FUNC_"];

/** Whether a server's env may not set `key` (see RESERVED_KEYS). */
export function isReservedEnvKey(key: string): boolean {
  return RESERVED_KEYS.has(key) || RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export const ENV_KEY_RESERVED = "ENV_KEY_RESERVED";

/**
 * Refuses (400 ENV_KEY_RESERVED) a server's env, as a create or a save sends
 * it, that sets a key that is the panel's. The one check for every way a
 * server's env is written.
 */
export function assertServerEnv(env: unknown): void {
  if (env === null || typeof env !== "object") return;
  const keys = env instanceof Map ? [...env.keys()] : Object.keys(env);
  const reserved = keys.filter((key): key is string => typeof key === "string" && isReservedEnvKey(key));
  if (reserved.length > 0) {
    throw new HttpError(
      400,
      `These environment variables are the panel's and cannot be set for a server: ${reserved.join(", ")}`,
      ENV_KEY_RESERVED,
    );
  }
}
