import "server-only";

import { ServerModel, type IServer } from "@/lib/db/models/server";
import { CONFIG_LABEL } from "@/lib/docker/config-fingerprint";
import { deployConfigFromDoc } from "@/lib/docker/helpers";
import { holdLifecycleOp, isLifecycleOpActive, STOP_TIMEOUT_SECONDS } from "@/lib/docker/lifecycle-ops";
import { droppedEnvKeys } from "@/lib/docker/reserved-env";
import { isContainerNotFound } from "@/lib/docker/status-sync";
import { fingerprintDataDir, hostFor, LOCAL_HOST_ID, onHost } from "@/lib/hosts";
import { hostHardens } from "@/lib/servers/hardening";
import { HARDENED_LABEL } from "@/host/rules/hardening";

/**
 * Whether a server's container is the one the panel would make now, and what
 * becomes of one that is not.
 *
 * A container keeps what it was made with: its settings (stamped in its
 * CONFIG_LABEL) and its env. One made before the panel refused an env key
 * (reserved-env: LD_PRELOAD and the like, read by the image's start, which
 * runs as root) still holds that key, whatever the server's record says now.
 * A start of the panel makes such a container anew. A stopped server's
 * container is kept for a quick start, but the panel is not the only one to
 * start it: the runner of a node starts it on its own when the node boots
 * (autonomy). So it is kept only while it is current.
 */

/** Containers whose env was read, by host and id: a container's env never changes. */
const ENV_KEPT = 1000;
/** How long a failure to read one counts, before it is asked again. */
const ENV_FAILED_MS = 60_000;

type Read = { env: string[] } | { failedAt: number };

declare global {
  var aetheraGivenEnv: Map<string, Read> | undefined;
}

const read = () => (globalThis.aetheraGivenEnv ??= new Map());

/** For tests, whose containers' ids come again: forgets every env read. */
export function forgetGivenEnv(): void {
  read().clear();
}

/**
 * The env the server's container was given beyond its image's own (see
 * HostContainers.givenEnv). Null when it is gone; undefined when that cannot
 * be told: a runner from before the order, or a host that did not answer.
 */
async function givenEnvOf(server: IServer, containerId: string): Promise<string[] | null | undefined> {
  const key = `${server.host ?? LOCAL_HOST_ID}:${containerId}`;
  const known = read().get(key);
  if (known && "env" in known) return known.env;
  if (known && Date.now() - known.failedAt < ENV_FAILED_MS) return undefined;

  let env: string[] | null;
  try {
    env = await hostFor(server).containers.givenEnv(containerId);
  } catch {
    read().set(key, { failedAt: Date.now() });
    return undefined;
  }
  if (env === null) {
    read().delete(key);
    return null;
  }
  read().delete(key);
  read().set(key, { env });
  while (read().size > ENV_KEPT) read().delete(read().keys().next().value!);
  return env;
}

/** The keys of a container's env ("NAME=value" each) the panel now drops (see droppedEnvKeys). */
export function droppedKeysIn(env: readonly string[]): string[] {
  const vars = new Map<string, string>();
  for (const entry of env) {
    const at = entry.indexOf("=");
    vars.set(at < 0 ? entry : entry.slice(0, at), at < 0 ? "" : entry.slice(at + 1));
  }
  return droppedEnvKeys(vars);
}

/**
 * Whether the server's container holds an env key the panel now drops: read
 * from the container, never from the record, which may have been saved anew
 * since. False when that cannot be told (see givenEnvOf).
 */
export async function containerHoldsDroppedEnv(server: IServer, containerId: string): Promise<boolean> {
  const env = await givenEnvOf(server, containerId);
  return !!env && droppedKeysIn(env).length > 0;
}

/**
 * Whether the server's container lacks the hardened label (HARDENED_LABEL):
 * made before its host hardened, or by a host that did not. Docker's own
 * restarts (after a crash, a reboot) start such a container as it is; the
 * panel's next start or restart makes it anew (isCurrentContainer). False
 * when it is gone or cannot be read. The caller knows whether the host hardens.
 */
export async function containerLacksHardening(server: IServer, containerId: string): Promise<boolean> {
  const seen = await hostFor(server)
    .containers.inspect(containerId)
    .catch(() => null);
  return !!seen && seen.labels[HARDENED_LABEL] !== "true";
}

/**
 * Whether the server's container is the one the panel would make now from
 * `server`: made from these settings (its stamp), hardened if its host hardens
 * now (AETHERA_SERVER_HARDENING: one made before it was turned on is made
 * anew, not started as it is), and holding no env key the panel now drops.
 * Null when it is gone.
 */
export async function isCurrentContainer(server: IServer, containerId: string): Promise<boolean | null> {
  const seen = await hostFor(server).containers.inspect(containerId);
  if (!seen) return null;
  if (seen.labels[HARDENED_LABEL] !== "true" && (await hostHardens(server.host)) === true) return false;

  let wanted: string | undefined;
  try {
    wanted = deployConfigFromDoc(server, fingerprintDataDir(server)).labels?.[CONFIG_LABEL];
  } catch {
    // What the panel would make cannot be told: not this one, then.
    return false;
  }
  if (!wanted || seen.labels[CONFIG_LABEL] !== wanted) return false;
  return !(await containerHoldsDroppedEnv(server, containerId));
}

/**
 * Keeps the server's (stopped) container only if it is current (see
 * isCurrentContainer); removes it otherwise, so the next start makes it anew.
 * Says whether it is kept: false when it was removed or is gone.
 */
export async function keepIfCurrent(server: IServer, containerId: string): Promise<boolean> {
  const current = await isCurrentContainer(server, containerId);
  if (current === null) return false;
  if (current) return true;
  try {
    // Normally already stopped; if not, the server saves first.
    await hostFor(server).containers.remove(containerId, {
      mode: "replace",
      stopTimeoutSeconds: STOP_TIMEOUT_SECONDS,
    });
  } catch (err) {
    if (!isContainerNotFound(err)) throw err;
  }
  return false;
}

/**
 * The containers the stopped servers of a host kept, each removed unless it
 * is current (keepIfCurrent): those kept before the panel checked them at a
 * stop. Run when a node's runner connects, before its next boot could start
 * them. A server the panel is busy with is left to that.
 */
export async function removeOutdatedKeptContainers(hostId: string): Promise<void> {
  const servers = await ServerModel.find({
    status: "stopped",
    containerId: { $nin: [null, ""] },
    move: null,
    ...onHost(hostId),
  });
  for (const server of servers) {
    const serverId = server._id.toString();
    if (isLifecycleOpActive(serverId)) continue;
    const release = holdLifecycleOp(serverId);
    try {
      const containerId = server.containerId!;
      if (await keepIfCurrent(server, containerId)) continue;
      await ServerModel.updateOne(
        { _id: server._id, status: "stopped", containerId },
        { $unset: { containerId: 1, containerStatus: 1 } },
      );
    } catch (err) {
      console.warn(`[kept-container] Could not check the kept container of server ${serverId}:`, err);
    } finally {
      release();
    }
  }
}
