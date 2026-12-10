import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { ServerModel } from "@/lib/db/models/server";
import { HttpError, badRequest } from "@/lib/api/errors";
import { hostFor, LOCAL_HOST_ID } from "@/lib/hosts";
import { isHostError } from "@/host/errors";
import { ROUTER_PORT } from "@/host/rules/routing";
import { playersDomainOf } from "@/lib/routing/routes-sync";

/**
 * Is a port free for a server?
 *
 * A port is taken per host. Two things are asked, because neither answers
 * alone:
 *
 *   - the database: does another server of the same host have the port in
 *     its settings, as its game port or its RCON port? This is what sees a
 *     server that is stopped right now.
 *   - the host: does a container publish the port, or does something listen
 *     on it? This is what sees everything the panel knows nothing of.
 *
 * A server reached by name (hostname routing) has no game port of its own:
 * its `port` is not counted, its RCON port is. On a host with a players'
 * domain the router holds port 25565.
 *
 * It is a check, not a reservation: between it and the start of the
 * container the port can still be taken.
 */

export interface PortQuestion {
  /** The ports a server is to have: its game port, and its RCON port if it has one. */
  ports: readonly number[];
  /** The host the server is on. No value means the local host. */
  host?: string | null;
  /** The server that asks, when it has settings already: its own ports do not count. */
  exceptServerId?: string;
  /** The server's own container, whose use of the port does not count on the host. */
  ignoreContainerId?: string;
  /**
   * Asks the host only what it knows without trying the port (Docker's list
   * of containers): for a page that checks while the user types. The create
   * and the change of a port ask in full.
   */
  quick?: boolean;
}

export interface PortUse {
  port: number;
  by: "server" | "container" | "listener" | "router";
}

export const PORT_IN_USE = "PORT_IN_USE";

function isLocal(host: string | null | undefined): boolean {
  return !host || host === LOCAL_HOST_ID;
}

function assertPorts(ports: readonly unknown[]): asserts ports is readonly number[] {
  for (const port of ports) {
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw badRequest("A port must be a whole number between 1 and 65535");
    }
  }
}

/** Who has one of the ports on the host, or null if all of them are free. */
export async function findPortUse(question: PortQuestion): Promise<PortUse | null> {
  const { ports, host, exceptServerId, ignoreContainerId, quick } = question;
  assertPorts(ports);
  if (ports.length === 0) return null;
  await connectDB();

  // On a host that routes by name, the router has the players' port.
  if (ports.includes(ROUTER_PORT) && (await playersDomainOf(isLocal(host) ? LOCAL_HOST_ID : host!))) {
    return { port: ROUTER_PORT, by: "router" };
  }
  const notRouted = { "route.name": { $not: { $type: "string" as const } } };

  const other = await ServerModel.findOne({
    ...(exceptServerId ? { _id: { $ne: new mongoose.Types.ObjectId(exceptServerId) } } : {}),
    $or: [
      {
        // A server without a host is on the local one (null also matches "not set").
        host: isLocal(host) ? { $in: [null, LOCAL_HOST_ID] } : host,
        $or: [{ port: { $in: ports }, ...notRouted }, { rconPort: { $in: ports } }],
      },
      {
        // One on its way to the host takes its ports there already: the game
        // port it gets there (its own, or the one picked for the move).
        "move.to": isLocal(host) ? LOCAL_HOST_ID : host,
        $or: [
          { "move.port": { $in: ports }, "move.routeName": null },
          { "move.port": null, port: { $in: ports }, ...notRouted },
          { rconPort: { $in: ports } },
        ],
      },
    ],
  })
    .select("port rconPort move route")
    .lean();
  if (other) {
    const gamePort = other.route?.name ? null : other.port;
    const movePort = other.move?.routeName ? null : other.move?.port;
    const port = ports.find((p) => p === gamePort || p === other.rconPort || p === movePort) ?? ports[0];
    return { port, by: "server" };
  }

  const onHost = hostFor({ host });
  for (const port of ports) {
    let answer;
    try {
      answer = await onHost.ports.check(port, { ignoreContainerId, quick });
    } catch (err) {
      // The page's check while the user types: a node that is away says
      // nothing about the port, as "unknown" does. The create asks in full.
      if (quick && isHostError(err) && err.code === "HOST_UNREACHABLE") return null;
      throw err;
    }
    // "unknown": the host could not be asked. That says nothing about the
    // port; the start of the container will.
    if (answer.status === "taken") return { port, by: answer.by };
  }
  return null;
}

/**
 * Refuses with 409 when one of the ports is in use. The answer says which
 * port and whether it is a server's or the host's, never whose: the other
 * server may be in a project the one who asks cannot see.
 */
export async function assertPortsFree(question: PortQuestion): Promise<void> {
  const use = await findPortUse(question);
  if (!use) return;

  throw new HttpError(
    409,
    use.by === "server"
      ? `Port ${use.port} is already used by another server`
      : use.by === "router"
        ? `Port ${use.port} belongs to the router of this host, which reaches servers by name`
        : `Port ${use.port} is already in use on the host`,
    PORT_IN_USE,
  );
}
