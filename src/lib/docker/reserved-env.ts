import { EnvKeysError } from "@/lib/api/errors";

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
  // What glibc keeps from setuid programs: they steer its loader, its
  // conversions and its resolver in a root process (GLIBC_TUNABLES was
  // CVE-2023-4911, and a tenant picks the image's tag).
  "GLIBC_TUNABLES",
  "GCONV_PATH",
  "LOCPATH",
  "NLSPATH",
  "HOSTALIASES",
  "RES_OPTIONS",
  "LOCALDOMAIN",
  ...Object.keys(GAME_USER_ENV),
]);
const RESERVED_PREFIXES = ["LD_", "BASH_FUNC_", "MALLOC_"];

/**
 * A plain env name, the one the node guard takes too. Docker takes the text
 * before the first `=` as a variable's name, so a key such as
 * `BASH_ENV=$(...)` or `PATH=/data:` would set a reserved variable under a
 * name no list matches. Only names like this reach a container.
 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Whether `key` is a plain env name (see ENV_NAME). */
export function isPlainEnvName(key: string): boolean {
  return ENV_NAME.test(key);
}

/** Whether a server's env may not set `key` (see RESERVED_KEYS). */
export function isReservedEnvKey(key: string): boolean {
  return RESERVED_KEYS.has(key) || RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Whether a key of a server's env may reach its container: a plain name that
 * is not the panel's. What fails is dropped when the spec is built.
 */
export function isServerEnvKey(key: string): boolean {
  return isPlainEnvName(key) && !isReservedEnvKey(key);
}

/**
 * The keys of a server's stored env that its container does not get (see
 * isServerEnvKey): stored before the panel refused them. A key of the game's
 * user that holds the panel's own value is left out: the container gets that
 * all the same.
 */
export function droppedEnvKeys(env: unknown): string[] {
  if (env === null || typeof env !== "object") return [];
  const entries = env instanceof Map ? [...env.entries()] : Object.entries(env);
  return entries
    .map(([key, value]) => [String(key), String(value)] as const)
    .filter(([key, value]) => !isServerEnvKey(key) && !(Object.hasOwn(GAME_USER_ENV, key) && GAME_USER_ENV[key] === value))
    .map(([key]) => key);
}

export const ENV_KEY_INVALID = "ENV_KEY_INVALID";
export const ENV_KEY_RESERVED = "ENV_KEY_RESERVED";

/**
 * Refuses a server's env, as a create or a save sends it, with a key that is
 * no plain env name (400 ENV_KEY_INVALID) or that is the panel's (400
 * ENV_KEY_RESERVED), and names the keys it refused (EnvKeysError). The one
 * check for every way a server's env is written.
 */
export function assertServerEnv(env: unknown): void {
  if (env === null || typeof env !== "object") return;
  const keys = env instanceof Map ? [...env.keys()] : Object.keys(env);
  const invalid = keys.filter((key) => typeof key !== "string" || !isPlainEnvName(key)).map(String);
  if (invalid.length > 0) {
    throw new EnvKeysError(
      `These are not names of environment variables: ${invalid.map((key) => JSON.stringify(key)).join(", ")}. ` +
        "A name is letters, digits and underscores, and does not start with a digit",
      ENV_KEY_INVALID,
      invalid,
    );
  }
  const reserved = keys.filter((key): key is string => isReservedEnvKey(key as string));
  if (reserved.length > 0) {
    throw new EnvKeysError(
      `These environment variables are the panel's and cannot be set for a server: ${reserved.join(", ")}`,
      ENV_KEY_RESERVED,
      reserved,
    );
  }
}
