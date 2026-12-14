import { serverPidsLimit } from "../rules/hardening";

/**
 * AETHERA_SERVER_HARDENING: whether a server's container is created with
 * fewer rights. Read by rules/hardening.ts: on with true, 1, on, yes (or a
 * word it does not know), off with false, 0, off, no, and off when unset, so
 * an installation from before it was the default keeps what it had. The
 * installers write it out: on unless the owner says off. Tried with the real
 * itzg/minecraft-server image: vanilla, Paper with a plugin, a world made
 * without it and a folder owned by root or by the server's user all start,
 * stop and keep their world.
 *
 * It does not go with the image's autopause (ENABLE_AUTOPAUSE): its knockd
 * gains NET_RAW through file capabilities, which no-new-privileges refuses.
 * A hardened host refuses to make a container that turns it on (containers.ts);
 * the panel refuses such a server before it asks (lib/servers/hardening.ts).
 *
 * On, the container gets no new privileges (a setuid program in it cannot
 * gain any) and keeps only the capabilities the image's start needs: it sets
 * the owner of the server's files (CHOWN, DAC_OVERRIDE, FOWNER), switches
 * from root to the server's user (SETUID, SETGID) and passes the stop signal
 * on (KILL). All other capabilities Docker gives a container are dropped.
 * Its processes and threads are limited as well (AETHERA_SERVER_PIDS_LIMIT,
 * 4096 unless set; see rules/hardening.ts), so a fork bomb stops there.
 *
 * The panel reads it from its own environment for the servers on its machine;
 * a node's runner from its own, for the servers on that node. It applies to
 * containers created while it is on.
 */
export { serverHardening } from "../rules/hardening";

export const SERVER_CAPABILITIES = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"] as const;

/** What the orchestrator turns into CapDrop, CapAdd and SecurityOpt of the container. */
export function hardenedSecurity(): { capDrop: string[]; capAdd: string[]; noNewPrivileges: true } {
  return { capDrop: ["ALL"], capAdd: [...SERVER_CAPABILITIES], noNewPrivileges: true };
}

/** What the orchestrator turns into the container's PidsLimit (AETHERA_SERVER_PIDS_LIMIT). */
export function hardenedPids(): { limit: number } {
  return { limit: serverPidsLimit() };
}

/** Docker's inspect of a container's host settings, as far as its hardening goes. */
export interface HostSettingsSeen {
  CapDrop?: string[] | null;
  CapAdd?: string[] | null;
  SecurityOpt?: string[] | null;
  PidsLimit?: number | null;
  Privileged?: boolean | null;
}

/** A capability as Docker may spell it back: CAP_CHOWN or CHOWN, in any case. */
const capability = (name: string) => name.trim().toUpperCase().replace(/^CAP_/, "");

/**
 * Whether a container's host settings are those a hardening host gives it
 * (hardenedSecurity, hardenedPids): the capabilities it drops all dropped,
 * none added beyond the server's, no new privileges, a pids limit, and not
 * privileged. Only then may the hardened label say so: Docker merges an
 * image's labels into its container's, so an image can carry that label too,
 * and a container hardened before it had a pids limit carries it without one.
 *
 * `dockerLimitsPids`: whether the host's Docker can limit a container's
 * processes (its info's PidsLimit). One without the pids controller drops
 * the limit when it makes the container ("PIDs limit discarded"): there a
 * container has every setting it can have without one.
 */
export function showsHardening(
  seen: HostSettingsSeen | Record<string, unknown> | null | undefined,
  dockerLimitsPids: boolean,
): boolean {
  if (!seen) return false;
  const host = seen as HostSettingsSeen;
  if (host.Privileged === true) return false;
  const security = hardenedSecurity();
  const dropped = new Set((host.CapDrop ?? []).map(capability));
  if (!security.capDrop.every((cap) => dropped.has(cap))) return false;
  const allowed = new Set(security.capAdd);
  if (!(host.CapAdd ?? []).map(capability).every((cap) => allowed.has(cap))) return false;
  const noNewPrivileges = (host.SecurityOpt ?? []).some((option) => /^no-new-privileges(?:[:=]true)?$/i.test(option.trim()));
  if (security.noNewPrivileges && !noNewPrivileges) return false;
  if (!dockerLimitsPids) return true;
  // hardenedPids always gives one: a container without any was not made by it.
  return typeof host.PidsLimit === "number" && host.PidsLimit > 0;
}
