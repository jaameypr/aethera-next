import "server-only";

import { ServerModel, type IServer } from "@/lib/db/models/server";
import type { ContainerInspection } from "@/host/types";
import { CONFIG_LABEL } from "@/lib/docker/config-fingerprint";
import { deployConfigFromDoc } from "@/lib/docker/helpers";
import { holdLifecycleOp, isLifecycleOpActive, STOP_TIMEOUT_SECONDS } from "@/lib/docker/lifecycle-ops";
import { droppedEnvKeys } from "@/lib/docker/reserved-env";
import { isContainerNotFound, syncServerStatusChanged } from "@/lib/docker/status-sync";
import { CONTAINER_RUNNING_TEXT, isHostError } from "@/host/errors";
import { fingerprintDataDir, hostFor, LOCAL_HOST_ID, onHost } from "@/lib/hosts";
import { hostHardens } from "@/lib/servers/hardening";
import { sendServerEventToDiscordModule } from "@/lib/services/discord-module.service";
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
 * `server`: made from these settings (its stamp), hardened if its host hardens
 * now (AETHERA_SERVER_HARDENING: one made before it was turned on is made
 * anew, not started as it is), and holding no env key the panel now drops.
 * Never while a PROXY kind is to be turned off in its folder (proxyOff): only
 * a deploy does that. Null when it is gone.
 */
export async function isCurrentContainer(server: IServer, containerId: string): Promise<boolean | null> {
  const seen = await hostFor(server).containers.inspect(containerId);
  if (!seen) return null;
  if (seen.labels[HARDENED_LABEL] !== "true" && (await hostHardens(server.host)) === true) return false;

  let wanted: string | undefined;
  try {
    const config = deployConfigFromDoc(server, fingerprintDataDir(server));
    if (config.proxyOff) return false;
    wanted = config.labels?.[CONFIG_LABEL];
  } catch {
    // What the panel would make cannot be told: not this one, then.
    return false;
  }
  if (!wanted || seen.labels[CONFIG_LABEL] !== wanted) return false;
  return !(await containerHoldsDroppedEnv(server, containerId));
}

/**
 * Removes the container of a server that is stopped on the record, only if
 * Docker has it stopped too: false when it runs (a start since the last look,
 * which the removal's own refusal found: no round trip is left between a look
 * and the removal). A runner of before this way to remove removes it as it
 * always did, after the look the caller made last.
 */
async function removeKeptIfStopped(server: IServer, containerId: string): Promise<boolean> {
  try {
    await hostFor(server).containers.remove(containerId, { mode: "stopped" });
    return true;
  } catch (err) {
    if (isContainerNotFound(err)) return true;
    if (isHostError(err) && err.code === "REFUSED") {
      if (err.message === CONTAINER_RUNNING_TEXT) return false;
      // An older runner does not know the way: it is removed as before.
      if (/Not a way to remove a container/.test(err.message)) {
        await removeKept(server, containerId);
        return true;
      }
    }
    throw err;
  }
}

/** Removes a container that is not to be kept. One that is gone counts as removed. */
async function removeKept(server: IServer, containerId: string): Promise<void> {
  try {
    // Normally already stopped; if not, the server saves first.
    await hostFor(server).containers.remove(containerId, {
      mode: "replace",
      stopTimeoutSeconds: STOP_TIMEOUT_SECONDS,
    });
  } catch (err) {
    if (!isContainerNotFound(err)) throw err;
  }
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
  await removeKept(server, containerId);
  return false;
}

/** Docker runs it, or is about to run it again. */
function isUp(seen: ContainerInspection): boolean {
  return !!seen.state && (seen.state.running || seen.state.status === "restarting");
}

/**
 * The containers the stopped servers of a host kept, each removed unless it
 * is current (see isCurrentContainer): those kept before the panel checked
 * them at a stop. Run when a node's runner connects, before its next boot
 * could start them. A server the panel is busy with is left to that.
 * One whose container the node's runner started meanwhile is stored running.
 */
export async function removeOutdatedKeptContainers(hostId: string): Promise<void> {
  const listed = await ServerModel.find({
    status: "stopped",
    containerId: { $nin: [null, ""] },
    move: null,
    ...onHost(hostId),
  })
    .select("_id containerId name")
    .lean<Pick<IServer, "_id" | "containerId" | "name">[]>();
  for (const { _id, containerId, name } of listed) {
    const serverId = _id.toString();
    if (isLifecycleOpActive(serverId)) continue;
    const release = holdLifecycleOp(serverId);
    let startedMeanwhile = false;
    try {
      startedMeanwhile = await removeIfOutdated(hostId, _id, containerId!);
    } catch (err) {
      console.warn(`[kept-container] Could not check the kept container of server ${serverId}:`, err);
    } finally {
      release();
    }
    // Its start event came while the pass held the server, and was let go:
    // stored now, and said, as that event would have (#121).
    if (startedMeanwhile) {
      try {
        // Said by this write only: the start event's handler may have
        // stored it running first, and said so.
        const { changed } = await syncServerStatusChanged(serverId);
        if (changed?.to === "running") {
          // Never rejects: the Discord module being away does not hold the pass.
          void sendServerEventToDiscordModule(serverId, "SERVER_STARTED", name, "Server is now online.");
        }
      } catch (err) {
        console.warn(`[kept-container] Could not sync server ${serverId}:`, err);
      }
    }
  }
}

/**
 * One server's kept container, for removeOutdatedKeptContainers. A held
 * lifecycle op is a count, not a lock: a user's start of the server can run
 * meanwhile, and so can the node's own start after its boot. True when
 * that start was found: the container is left running.
 */
async function removeIfOutdated(hostId: string, _id: IServer["_id"], containerId: string): Promise<boolean> {
  // The server as it is now, still stopped with this container: the list
  // was read before the loop, and the server's settings may have changed
  // since, or changed back, or a start may have taken it.
  const stillKept = { _id, status: "stopped" as const, containerId, move: null, ...onHost(hostId) };
  const server = await ServerModel.findOne(stillKept);
  if (!server) return false;

  const current = await isCurrentContainer(server, containerId);
  if (current) return false;
  if (current === null) {
    // Gone: nothing to remove, only the id to drop.
    await ServerModel.updateOne(stillKept, { $unset: { containerId: 1, containerStatus: 1 } });
    return false;
  }

  // Taken first, and only while it is still stopped with this container: a
  // start that claimed the server in the meantime got it with the container,
  // and judges it itself (it reuses one that is current by its own record).
  // The server's page shows "stopping" for the moment the container is
  // removed (seconds, once per outdated container, when its node connects),
  // and its actions are refused then. That is intended (#121, 5): a state of
  // its own would need a place in every page and in the runner's list, and
  // "stopping" is what keeps the starts off. The README says so.
  // "stopping" keeps every later start off it until the container is gone, a
  // user's and the node's boot start alike, and keeps the container on the
  // record: a panel that ends meanwhile leaves it where the next compare and
  // pass find it (the compare stores it stopped, with the container while
  // that is still there).
  const taken = await ServerModel.updateOne(stillKept, { $set: { status: "stopping" } });
  if (taken.modifiedCount === 0) return false;

  let removed = false;
  try {
    // Started since the record said stopped, by the node's runner after its
    // boot: not taken down under its players. Stored running once the pass
    // lets the server go, and the server's page says what it holds. Looked at
    // last, right before the removal: the runner may have started it while
    // the pass judged it.
    const seen = await hostFor(server).containers.inspect(containerId);
    if (seen && isUp(seen)) return true;
    // A start after that look is found by the removal itself (Docker refuses a running container).
    if (!(await removeKeptIfStopped(server, containerId))) return true;
    removed = true;
    return false;
  } finally {
    // Stopped again, without the container once it is gone. Still there (up,
    // or the removal failed): kept on the record, for the next pass.
    await ServerModel.updateOne(
      { _id, status: "stopping", containerId, ...onHost(hostId) },
      removed
        ? { $set: { status: "stopped" }, $unset: { containerId: 1, containerStatus: 1 } }
        : { $set: { status: "stopped" } },
    );
  }
}
