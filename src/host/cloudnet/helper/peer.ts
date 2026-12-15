import { lstat } from "node:fs/promises";

/**
 * Who is at the other end of the root helper's connection. systemd starts
 * one helper per connection to its socket (Accept=yes) and names the
 * instance after the peer's credentials (SO_PEERCRED): `<n>-<pid>-<uid>`,
 * handed over by the unit as `helper %i`. The helper takes requests from
 * the runner's user only, the owner of the runner's state folder. Any other
 * uid, and a missing or malformed name, is refused before a byte of the
 * request is read: the socket's mode is the first guard, this the second.
 */

const INSTANCE = /^(\d{1,10})-(\d{1,10})-(\d{1,10})$/;

/** The peer's uid in systemd's instance name, or null when it is not one. */
export function peerUid(instance: string | undefined): number | null {
  if (typeof instance !== "string") return null;
  const match = INSTANCE.exec(instance);
  return match ? Number(match[3]) : null;
}

/**
 * Why the helper does not serve the connection named `instance`, or null
 * when its peer is the owner of `runnerStateDir` (the runner's user).
 */
export async function peerProblem(instance: string | undefined, runnerStateDir: string): Promise<string | null> {
  if (instance === undefined || instance === "") return "The helper was started without its connection's name (helper %i)";
  const uid = peerUid(instance);
  if (uid === null) return "The helper's connection name is not systemd's <n>-<pid>-<uid>";
  let owner: number;
  try {
    const info = await lstat(runnerStateDir);
    if (!info.isDirectory()) return "The runner's state folder is not a folder";
    owner = info.uid;
  } catch (err) {
    return `The runner's state folder cannot be read (${(err as NodeJS.ErrnoException).code ?? "error"})`;
  }
  if (uid !== owner) return "The helper takes requests from the runner's user only";
  return null;
}
