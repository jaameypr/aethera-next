import "server-only";

import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ServerMoveModel, type IServerMove } from "@/lib/db/models/server-move";
import { isHostError } from "@/host/errors";
import type { Host, ServerRef } from "@/host/types";
import { placeLocation } from "@/lib/hosts";
import { startForMove, stopForMove } from "@/lib/services/server.service";
import { syncServerStatus } from "@/lib/docker/status-sync";
import { ROUTER_PORT } from "@/host/rules/routing";
import { playersDomainOf } from "@/lib/routing/routes-sync";
import { MoveError, moveFailure, unreachable, notThere, messageOf, PORT_TAKEN, ROUTER_PORT_TAKEN } from "./failures";
import { hostOf, reachable, targetFolder, archiveReferenced } from "./hosts";
import { keysOn, ownPorts } from "@/lib/services/port-reservations";

/**
 * The keys of the server's ports on the host it is on, that another server
 * holds. Asked when it is about to start, not remembered from the switch: the
 * switch's note (portsLeftOut) can be lost with a failed write, or be stale.
 */
export async function portsHeldByOthers(serverId: IServerMove["serverId"]): Promise<string[]> {
  const server = await ServerModel.findById(serverId).select("host port rconPort route").lean<IServer>();
  if (!server) return [];
  const keys = keysOn(server.host, ownPorts(server));
  if (!keys.length) return [];
  const others = await ServerModel.find({ _id: { $ne: serverId }, portKeys: { $in: keys } })
    .select("portKeys")
    .lean<{ portKeys?: string[] }[]>();
  const held = new Set(others.flatMap((other) => other.portKeys ?? []));
  return keys.filter((key) => held.has(key));
}

/** What a move leaves on its hosts: put back, set aside or removed, as far as it is the move's own. */

/**
 * Removes the archives a move copied onto the target, where no record refers
 * to them and they are what the source has (by checksum): an archive that is
 * not the move's own is never touched.
 */
export async function removeCopies(move: IServerMove): Promise<void> {
  const target = hostOf(move.to);
  for (const backup of move.backups) {
    if (!backup.copied && !backup.sha256) continue;
    if (await archiveReferenced(backup.toHost, backup.toPath)) continue;
    const location = placeLocation(backup.toHost, backup.toPath);
    let there;
    try {
      there = await target.transfer.checksumArchive(location);
    } catch (err) {
      if (notThere(err)) continue;
      throw err;
    }
    if (there.sha256 === backup.sha256 && there.size === backup.size) await target.backups.remove(location);
  }
}

/**
 * Puts the source's folder back where it was if the move set it aside:
 * never is a server started over an empty folder while its own is aside.
 */
export async function putBackAside(move: IServerMove): Promise<void> {
  if (!move.sourceFolder) return;
  try {
    // Done already, or never set aside (only the folder is there): no error.
    await hostOf(move.from).transfer.restoreAside(move._id.toString(), move.sourceFolder);
  } catch (err) {
    if (notThere(err)) throw moveFailure("The server's folder is not on its source any more");
    throw err;
  }
  if (move.asideOnSource) await ServerMoveModel.updateOne({ _id: move._id }, { $set: { asideOnSource: false } });
}

/**
 * Puts the source's folder back (putBackAside) for a server that is not
 * started there again; says whether that is still owed: the source is away,
 * or putting it back failed. One whose folder is not there at all is owed
 * nothing.
 */
export async function putBackNowOrOwe(move: IServerMove): Promise<boolean> {
  if (!reachable(move.from)) return true;
  try {
    await putBackAside(move);
    return false;
  } catch (err) {
    console.warn(`[move] ${move._id}: the source's folder could not be put back yet:`, messageOf(err));
    return !(err instanceof MoveError);
  }
}

/**
 * Whether the server, on its own port 25565 there, would start over the
 * source's router: a source that reaches servers by name (a players' domain)
 * gave its router that port once the server stopped for the move.
 */
async function routerHasItsPort(move: IServerMove): Promise<boolean> {
  const server = await ServerModel.findById(move.serverId).select("port route").lean<Pick<IServer, "port" | "route">>();
  if (!server || server.route?.name || server.port !== ROUTER_PORT) return false;
  return !!(await playersDomainOf(move.from));
}

/**
 * Starts the server on its source again; says whether that is still owed.
 * What the server does there is looked at first: one that still runs (a
 * restart came during the chat warning) is left running, and a stop that a
 * restart cut is finished before the start. One whose port the source's
 * router has now is not started (ROUTER_PORT), nor one that went back there
 * without a port another server reserved meanwhile (PORT_TAKEN): its folder is
 * put back, and the user gives it another port or a name.
 */
export async function restartOnSource(
  move: IServerMove,
): Promise<{ owed: boolean; error?: string; code?: typeof ROUTER_PORT_TAKEN | typeof PORT_TAKEN }> {
  if (!reachable(move.from)) return { owed: true };
  const serverId = move.serverId.toString();
  const id = move._id.toString();
  const actor = move.startedBy.toString();
  try {
    await putBackAside(move);
    const before = await ServerModel.findById(move.serverId).select("status").lean<Pick<IServer, "status">>();
    await syncServerStatus(serverId);
    const now = await ServerModel.findById(move.serverId).select("status").lean<Pick<IServer, "status">>();
    if (now?.status === "running" || now?.status === "starting") {
      if (before?.status !== "stopping") return { owed: false };
      await stopForMove(serverId, id, actor);
    }
    if (await routerHasItsPort(move)) {
      return { owed: false, error: `port ${ROUTER_PORT} is the router's there now`, code: ROUTER_PORT_TAKEN };
    }
    const taken = await portsHeldByOthers(move.serverId);
    if (taken.length) {
      return {
        owed: false,
        error: `a port of it is another server's there now (${taken.join(", ")})`,
        code: PORT_TAKEN,
      };
    }
    await startForMove(serverId, id, actor);
    return { owed: false };
  } catch (err) {
    if (unreachable(err)) return { owed: true };
    return { owed: false, error: messageOf(err) };
  }
}

/** Removes the server's containers on a host: the one it knows, and any running one with its names. */
export async function removeServerContainers(host: Host, ref: ServerRef, known?: string | null): Promise<void> {
  const ids = new Set<string>(known ? [known] : []);
  for (const c of await host.containers.listRunningServers()) {
    if (c.labels["aethera.project"] === ref.projectKey && c.labels["aethera.identifier"] === ref.identifier) ids.add(c.id);
  }
  for (const id of ids) {
    try {
      await host.containers.remove(id, { mode: "force" });
    } catch (err) {
      if (!(isHostError(err) && err.code === "CONTAINER_NOT_FOUND")) throw err;
    }
  }
}

/** Bytes a move left on the target once its folder was set aside there: the folder and the archive copies. */
export async function leftOnTarget(move: IServerMove): Promise<number> {
  const folder = (await hostOf(move.to).transfer.asideSize(move._id.toString()).catch(() => null)) ?? 0;
  return folder + move.backups.filter((b) => b.copied).reduce((sum, b) => sum + (b.size ?? 0), 0);
}

/**
 * Sets the target's folder of a move that goes back aside there, as going
 * back by hand does: it may hold what was played on the target. One that is
 * not there (any more) leaves only the archive copies for the confirmation.
 */
export async function setAsideOnTarget(move: IServerMove): Promise<void> {
  try {
    await hostOf(move.to).transfer.setAside(move._id.toString(), targetFolder(move));
  } catch (err) {
    if (!notThere(err)) throw err;
  }
}

/** The archives of a move on the host its copy was left on that no record refers to: what a confirmation removes. */
export async function leftArchives(move: IServerMove, hostId: string): Promise<{ host: string; path: string }[]> {
  const out: { host: string; path: string }[] = [];
  for (const backup of move.backups) {
    if (!backup.copied) continue;
    const [placeHost, placePath] =
      hostId === move.from ? [backup.fromHost, backup.fromPath] : [backup.toHost, backup.toPath];
    // Never an archive a record refers to.
    if (await archiveReferenced(placeHost, placePath)) continue;
    out.push({ host: placeHost, path: placePath });
  }
  return out;
}
