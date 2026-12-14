import "server-only";

import { ServerModel, type IServer } from "@/lib/db/models/server";
import { CONFIG_LABEL } from "@/lib/docker/config-fingerprint";
import { deployConfigFromDoc } from "@/lib/docker/helpers";
import { holdLifecycleOp, isLifecycleOpActive, STOP_TIMEOUT_SECONDS } from "@/lib/docker/lifecycle-ops";
import { droppedEnvKeys } from "@/lib/docker/reserved-env";
import { isContainerNotFound } from "@/lib/docker/status-sync";
import { fingerprintDataDir, hostFor, LOCAL_HOST_ID, onHost } from "@/lib/hosts";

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

/**
 * Containers looked at, by host and id: whether each holds an env key the
 * panel now drops. A container's env never changes. Only that is kept, never
 * the env itself: it holds the server's secrets (CF_API_KEY and the like).
 */
const ENV_KEPT = 1000;
/** How long a failure to read one counts, before it is asked again. */
const ENV_FAILED_MS = 60_000;

type Read = { dropsKeys: boolean } | { failedAt: number };

declare global {
  var aetheraGivenEnv: Map<string, Read> | undefined;
}

const read = () => (globalThis.aetheraGivenEnv ??= new Map());

/** Notes what was read of a container, the newest last; the oldest go past ENV_KEPT, failures too. */
function remember(key: string, value: Read): void {
  const known = read();
  known.delete(key);
  known.set(key, value);
  while (known.size > ENV_KEPT) known.delete(known.keys().next().value!);
}

/** For tests, whose containers' ids come again: forgets every env read. */
export function forgetGivenEnv(): void {
  read().clear();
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
 * from the container (see HostContainers.givenEnv), never from the record,
 * which may have been saved anew since. False when it is gone, or when that
 * cannot be told: a runner from before the order, or a host that did not
 * answer.
 */
export async function containerHoldsDroppedEnv(server: IServer, containerId: string): Promise<boolean> {
  const key = `${server.host ?? LOCAL_HOST_ID}:${containerId}`;
  const known = read().get(key);
  if (known && "dropsKeys" in known) return known.dropsKeys;
  if (known && Date.now() - known.failedAt < ENV_FAILED_MS) return false;

  let env: string[] | null;
  try {
    env = await hostFor(server).containers.givenEnv(containerId);
  } catch {
    remember(key, { failedAt: Date.now() });
    return false;
  }
  if (env === null) {
    read().delete(key);
    return false;
  }
  const dropsKeys = droppedKeysIn(env).length > 0;
  remember(key, { dropsKeys });
  return dropsKeys;
}

/**
 * Whether the server's container is the one the panel would make now from
 * `server`: made from these settings (its stamp), and holding no env key the
 * panel now drops. Null when it is gone.
 */
export async function isCurrentContainer(server: IServer, containerId: string): Promise<boolean | null> {
  const seen = await hostFor(server).containers.inspect(containerId);
  if (!seen) return null;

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
