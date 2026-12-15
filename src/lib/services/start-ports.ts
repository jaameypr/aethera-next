import "server-only";

import type mongoose from "mongoose";
import { ServerModel } from "@/lib/db/models/server";
import { HttpError } from "@/lib/api/errors";
import { RCON_PORT_NONE_FREE } from "@/host/rules/ports";
import { ROUTER_PORT } from "@/host/rules/routing";
import { findPortUse } from "@/lib/services/port-check.service";
import {
  asRead,
  isPortKeyTaken,
  KEYED_FIELDS,
  keysHeldByOthers,
  keysOn,
  keysSharedFromBefore,
  ownPorts,
  portReservedRefusal,
  serverChanged,
  type Keyed,
  type Stored,
} from "@/lib/services/port-reservations";
import { withServerNamesLock } from "@/lib/services/server-folders.service";

/**
 * The ports of a server that starts are its own.
 *
 * A game port that another server reserves refuses the start: the server came
 * back from a move without it, and the port was given to another one
 * meanwhile. Which of the two gets another port is for their owners to say.
 *
 * The RCON port is the panel's own: it gives it to a server, no page shows a
 * way to change it, and no player knows it. One that another server reserves
 * is replaced by the start itself, with a free one.
 */

/** How many ports are looked at for a server that needs another RCON port. */
const RCON_PORT_TRIES = 100;

/** What decides the ports a container is made with. */
type Deployed = Keyed;

/** Whether a container made from `deployed` is on the host of the record, and publishes its ports. */
function publishesTheSame(deployed: Deployed, record: Stored): boolean {
  const keys = (server: Keyed) => keysOn(server.host, ownPorts(server)).sort().join();
  return keys(deployed) === keys(record);
}

/**
 * Sees to it, before a server starts, that the ports it is about to publish
 * are its own. A game port that another server reserves refuses the start
 * (409 PORT_RESERVED); an RCON port is replaced (takeFreeRconPort), but for a
 * server that moves: its move has its ports in hand. One that nobody reserves
 * becomes its own now (a server stored before keys existed); one it shares
 * from before keys existed with another server is left as it is: both start as
 * ever, and Docker says when the other one runs.
 *
 * `deployed`: what its container is about to be made from. A record that says
 * another host or other ports by then refuses the start (409 SERVER_CHANGED):
 * what is checked here is what is published.
 *
 * Returns whether the server got another RCON port: its record is read again
 * before a container is made from it.
 */
export async function reserveForStart(
  serverId: string | mongoose.Types.ObjectId,
  deployed?: Deployed,
): Promise<boolean> {
  let replaced = false;
  // Once more when the record or a key changed between the look and the write.
  for (let attempt = 0; attempt < 5; attempt++) {
    const server = await ServerModel.findById(serverId)
      .select(`${KEYED_FIELDS} containerId`)
      .lean<Stored & { containerId?: string }>();
    if (!server) return replaced;
    if (deployed && !replaced && !publishesTheSame(deployed, server)) throw serverChanged();

    const lacking = keysOn(server.host, ownPorts(server)).filter((key) => !server.portKeys?.includes(key));
    if (lacking.length === 0) return replaced;
    const held = await keysHeldByOthers(server._id, lacking);
    if (held.length > 0) {
      const game = new Set(keysOn(server.host, ownPorts({ ...server, rconPort: undefined })));
      const heldGame = held.filter((key) => game.has(key));
      if (heldGame.length > 0) throw portReservedRefusal(heldGame);
      if (server.move) throw portReservedRefusal(held);
      if (await takeFreeRconPort(server)) replaced = true;
      continue;
    }

    const shared = new Set(await keysSharedFromBefore(server._id, lacking));
    const free = lacking.filter((key) => !shared.has(key));
    if (free.length === 0) return replaced;
    try {
      const written = await ServerModel.updateOne(asRead(server), { $addToSet: { portKeys: { $each: free } } });
      if (written.matchedCount > 0) return replaced;
    } catch (err) {
      if (!isPortKeyTaken(err)) throw err;
    }
  }
  // It, or who has its ports, kept changing: nothing says that they are its own.
  throw serverChanged();
}

/** The ports looked at: those above the one it had, round to 1024; not its game port, nor the router's. */
function* rconCandidates(server: Stored): Generator<number> {
  let port = Math.max(server.rconPort ?? 0, 1023);
  for (let tries = 0; tries < RCON_PORT_TRIES; tries++) {
    port = port >= 65535 ? 1024 : port + 1;
    if (port !== server.port && port !== ROUTER_PORT) yield port;
  }
}

/**
 * Gives a server another RCON port, one that is free on its host, as a create
 * gives one: checked against the servers, what their moves hold and the
 * host's own ports, as one step among the creates on the host, and reserved
 * in the write that gives it. It counts as a changed setting, so a container
 * the server has from before is made anew with it; one that runs keeps its
 * port until then.
 *
 * False when the record changed since it was read (it is looked at again).
 * With no free port found, the start is refused (409 RCON_PORT_NONE_FREE).
 */
async function takeFreeRconPort(server: Stored & { containerId?: string }): Promise<boolean> {
  return withServerNamesLock(server.host, async () => {
    for (const port of rconCandidates(server)) {
      const taken = await findPortUse({
        ports: [port],
        host: server.host,
        exceptServerId: String(server._id),
        ignoreContainerId: server.containerId ?? undefined,
      });
      if (taken) continue;
      try {
        const written = await ServerModel.updateOne(asRead(server), {
          $set: { rconPort: port },
          $addToSet: { portKeys: { $each: keysOn(server.host, [{ port, protocol: "tcp" }]) } },
          $inc: { configRevision: 1 },
        });
        if (written.matchedCount === 0) return false;
        console.log(
          `[ports] Another server reserves RCON port ${server.rconPort} of server ${String(server._id)}: it has ${port} from its next container on`,
        );
        return true;
      } catch (err) {
        // Given to another server by another panel process meanwhile: the next one.
        if (!isPortKeyTaken(err)) throw err;
      }
    }
    throw new HttpError(
      409,
      `RCON port ${server.rconPort} is reserved by another server on this host, and no free port was found to replace it: ` +
        "delete a server or module of this host that is no longer needed, or stop another program that uses its ports, then start the server again",
      RCON_PORT_NONE_FREE,
    );
  });
}
