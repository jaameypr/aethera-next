import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { InstalledModuleModel } from "@/lib/db/models/installed-module";
import { ServerModel } from "@/lib/db/models/server";
import { HttpError, badRequest } from "@/lib/api/errors";
import { hostFor, LOCAL_HOST_ID } from "@/lib/hosts";
import { isHostError } from "@/host/errors";
import { portKey, type PortProtocol, type PublishedPort } from "@/host/rules/ports";
import { isCloudnetLocalPort, type LocalPorts } from "@/host/rules/local-node";
import { ROUTER_PORT } from "@/host/rules/routing";
import { localNode } from "@/lib/nodes/local-node";
import { playersDomainOf } from "@/lib/routing/routes-sync";
import { PORT_IN_USE, portKeysOf } from "@/lib/services/port-reservations";

export { PORT_IN_USE };

/**
 * Is a port free for a server?
 *
 * A port is taken per host and per protocol. These are asked, because
 * none answers alone:
 *
 *   - the reservations: does another server hold the port (its `portKeys`,
 *     see port-reservations)? This sees every server, stopped or not, also
 *     one on its way to the host, and also the source a moving server left.
 *   - the database: does another server of the same host have the port in
 *     its settings, as its game port or its RCON port? This is what sees a
 *     server stored before reservations, whose keys are not written yet. On
 *     the panel's machine, also the installed modules' ports, whether the
 *     module runs or not.
 *   - the host: does a container publish the port, or does something listen
 *     on it? This is what sees everything the panel knows nothing of. A node
 *     whose runner is older than protocol 5 cannot say it over UDP: that is
 *     "unknown", and the start says it.
 *
 * A server reached by name (hostname routing) has no game port of its own:
 * its `port` is not counted, its RCON port is. On a host with a players'
 * domain the router holds port 25565 over TCP. On the panel's own machine a
 * CloudNet node may have ports kept for it (lib/nodes/local-node): they are
 * given to no server, and the node enrolls only where none has one
 * (serverPortIn), both alone under the host's lock (withServerNamesLock).
 *
 * The check gives the reason; the reservation, written with the server's
 * port (see port-reservations), is what keeps two that ask at once from both
 * getting it. Between the check and the start of the container something of
 * the host can still take the port: the start then says so.
 */

export interface PortQuestion {
  /**
   * The ports a server is to have (see publishedPorts): its game port, and
   * its RCON port if it has one. A number alone is a port over TCP.
   */
  ports: readonly (number | PublishedPort)[];
  /** The host the server is on. No value means the local host. */
  host?: string | null;
  /** The server that asks, when it has settings already: its own ports do not count. */
  exceptServerId?: string;
  /** The module that asks (module-manager): its own port does not count. */
  exceptModuleId?: string;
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
  protocol: PortProtocol;
  by: "server" | "module" | "container" | "listener" | "router" | "cloudnet";
}

function isLocal(host: string | null | undefined): boolean {
  return !host || host === LOCAL_HOST_ID;
}

/** Whether a value is a port number: a whole number from 1 to 65535. */
export function isPortNumber(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** The ports asked about, each with its protocol; a refusal (400) for what is not one. */
function portsAsked(ports: readonly unknown[]): PublishedPort[] {
  return ports.map((entry) => {
    const { port, protocol } =
      typeof entry === "object" && entry !== null
        ? (entry as { port?: unknown; protocol?: unknown })
        : { port: entry, protocol: "tcp" };
    if (!isPortNumber(port)) throw badRequest("A port must be a whole number between 1 and 65535");
    if (protocol !== "tcp" && protocol !== "udp") throw badRequest('A port\'s protocol is "tcp" or "udp"');
    return { port, protocol };
  });
}

/** Who has one of the ports on the host, or null if all of them are free. */
export async function findPortUse(question: PortQuestion): Promise<PortUse | null> {
  const { host, exceptServerId, exceptModuleId, ignoreContainerId, quick } = question;
  const asked = portsAsked(question.ports);
  if (asked.length === 0) return null;
  await connectDB();
  const hostId = isLocal(host) ? LOCAL_HOST_ID : host!;
  const except = exceptServerId ? { _id: { $ne: new mongoose.Types.ObjectId(exceptServerId) } } : {};

  // On a host that routes by name, the router has the players' port.
  if (asked.some((p) => p.port === ROUTER_PORT && p.protocol === "tcp") && (await playersDomainOf(hostId))) {
    return { port: ROUTER_PORT, protocol: "tcp", by: "router" };
  }

  // A CloudNet node on this very machine has its ports, used or not: a
  // service of it may take one at any time, and no container shows it.
  const cloudnet = await localNode();
  if (cloudnet?.hosts.includes(hostId)) {
    const its = asked.find((p) => isCloudnetLocalPort(cloudnet, p.port, p.protocol));
    if (its) return { ...its, by: "cloudnet" };
  }

  // Another server reserves it.
  const keys = asked.map((p) => portKey(hostId, p));
  const holder = await ServerModel.findOne({ ...except, portKeys: { $in: keys } })
    .select("portKeys")
    .lean<{ portKeys?: string[] }>();
  if (holder) {
    const at = Math.max(0, keys.findIndex((key) => holder.portKeys?.includes(key)));
    return { port: asked[at].port, protocol: asked[at].protocol, by: "server" };
  }

  // Another server has it in its settings (game and RCON ports are over TCP).
  const ports = asked.filter((p) => p.protocol === "tcp").map((p) => p.port);
  const other = ports.length > 0 ? await settingsHolder(ports, host, except) : null;
  if (other) return { port: other, protocol: "tcp", by: "server" };

  // A module of the panel has it: they publish over TCP, on the panel's machine.
  if (hostId === LOCAL_HOST_ID && ports.length > 0) {
    const held = await InstalledModuleModel.findOne({
      assignedPort: { $in: ports },
      ...(exceptModuleId ? { moduleId: { $ne: exceptModuleId } } : {}),
    })
      .select("assignedPort")
      .lean<{ assignedPort: number }>();
    if (held) return { port: held.assignedPort, protocol: "tcp", by: "module" };
  }

  const onHost = hostFor({ host });
  for (const { port, protocol } of asked) {
    let answer;
    try {
      answer = await onHost.ports.check(port, { ignoreContainerId, quick, protocol });
    } catch (err) {
      // The page's check while the user types: a node that is away says
      // nothing about the port, as "unknown" does. The create asks in full.
      if (quick && isHostError(err) && err.code === "HOST_UNREACHABLE") return null;
      throw err;
    }
    // "unknown": the host could not be asked. That says nothing about the
    // port; the start of the container will.
    if (answer.status === "taken") return { port, protocol, by: answer.by };
  }
  return null;
}

/** Which of the TCP ports another server of the host has in its settings, or null. */
async function settingsHolder(
  ports: readonly number[],
  host: string | null | undefined,
  except: Record<string, unknown>,
): Promise<number | null> {
  const notRouted = { "route.name": { $not: { $type: "string" as const } } };

  const other = await ServerModel.findOne({
    ...except,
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
  if (!other) return null;
  const gamePort = other.route?.name ? null : other.port;
  const movePort = other.move?.routeName ? null : other.move?.port;
  return ports.find((p) => p === gamePort || p === other.rconPort || p === movePort) ?? ports[0];
}

/**
 * The first port of CloudNet's (`ports`) that a server of these hosts has, or
 * is on its way to take there, or a module of the panel's has on the panel's
 * machine; stopped ones too. Null: none. Asked before
 * a CloudNet node may run on the panel's machine: they keep their ports, and
 * CloudNet takes others.
 */
export async function serverPortIn(hosts: readonly string[], ports: LocalPorts): Promise<PublishedPort | null> {
  await connectDB();
  const local = hosts.includes(LOCAL_HOST_ID);
  const servers = await ServerModel.find({
    $or: [
      // A server without a host is on the local one (null also matches "not set").
      { host: { $in: local ? [null, ...hosts] : hosts } },
      { "move.to": { $in: hosts } },
      // What a server that moved away still holds here.
      ...hosts.map((host) => ({ portKeys: { $gte: `${host}:`, $lt: `${host};` } })),
    ],
  })
    .select("host port rconPort route move portKeys")
    .lean();
  const taken: PublishedPort[] = [];
  for (const server of servers) {
    // The settings as well: a server from before the reservations has no keys yet.
    for (const key of new Set([...(server.portKeys ?? []), ...portKeysOf(server)])) {
      const match = /^(.+):(\d{1,5})\/(tcp|udp)$/.exec(key);
      if (!match || !hosts.includes(match[1])) continue;
      const port = { port: Number(match[2]), protocol: match[3] as PortProtocol };
      if (isCloudnetLocalPort(ports, port.port, port.protocol)) taken.push(port);
    }
  }
  const modules = local ? await InstalledModuleModel.find({ assignedPort: { $gt: 0 } }).select("assignedPort").lean<{ assignedPort: number }[]>() : [];
  for (const { assignedPort: port } of modules) if (isCloudnetLocalPort(ports, port, "tcp")) taken.push({ port, protocol: "tcp" });
  return taken.sort((a, b) => a.port - b.port)[0] ?? null;
}

/**
 * Refuses with 409 when one of the ports is in use. The answer says which
 * port and whether it is a server's, a module's or the host's, never whose: the other
 * server may be in a project the one who asks cannot see.
 */
export async function assertPortsFree(question: PortQuestion): Promise<void> {
  const use = await findPortUse(question);
  if (!use) return;
  const port = use.protocol === "udp" ? `Port ${use.port} (UDP)` : `Port ${use.port}`;

  throw new HttpError(
    409,
    use.by === "server"
      ? `${port} is already used by another server`
      : use.by === "router"
        ? `${port} belongs to the router of this host, which reaches servers by name`
        : use.by === "module"
          ? `${port} is already used by a module of the panel`
          : use.by === "cloudnet"
            ? `${port} is kept for CloudNet on this machine`
            : `${port} is already in use on the host`,
    PORT_IN_USE,
  );
}
