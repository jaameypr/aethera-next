import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer, type IServerMoveMark } from "@/lib/db/models/server";
import { HttpError } from "@/lib/api/errors";
import { LOCAL_HOST_ID } from "@/lib/hosts";
import { PORT_RESERVED, portKey, publishedPorts, type PublishedPort } from "@/host/rules/ports";

/**
 * The ports a server reserves on its hosts.
 *
 * A check alone leaves a gap: between it and the write that gives a server a
 * port, another create, change or move (in this process or another panel
 * process) can pass the same check. So the port is reserved by the write
 * itself: each server carries the ports it publishes as keys,
 * `<host>:<port>/<protocol>`, under a unique index, and the write that gives
 * it a port writes the key with it. MongoDB applies a write to one record as
 * a whole, so of two writes that want one key, one is refused (E11000), in
 * whatever process it runs.
 *
 * What a server reserves (portKeysOf):
 *
 *   - on its host, the ports its container publishes there (publishedPorts:
 *     the game port unless it is reached by name, RCON when set; per
 *     protocol). A server reached by name reserves no game port: port 25565
 *     of a host that routes is the router's, and never a server's.
 *   - while it moves (its mark), also the ports it gets on the target. Its
 *     keys only grow while the move goes on: a server that returns to its
 *     source after the switch finds its ports there still its own. Once
 *     where it stays is decided, right before the move writes its end, the
 *     keys on the other host go (settleKeys), and with the mark again
 *     (unmark). Each write that switches the record between the hosts also
 *     adds the keys of where it goes (the move's serverToHost): a move whose
 *     end could not be written, and that switches after all (a target
 *     revoked meanwhile sends it back to its source), has its ports there
 *     again in that same write.
 *
 * Every write that works its keys out from what it read pins what it read
 * (keyedAs), so a change made meanwhile is not overwritten with keys that do
 * not fit it.
 *
 * A start holds its server to its ports (reserveForStart): one that another
 * server reserves is not taken from it. Servers stored before keys existed
 * may share a port of their host, and their owner runs one at a time: such a
 * port is reserved by neither, until one of them is the only one. No write
 * that leaves a port as it is gives it to one of them (keysForChange,
 * writeKeys, serverToHost): the other one would not start any more.
 */

export const PORT_IN_USE = "PORT_IN_USE";
/** A write that works out a server's ports found the server changed since it was read. */
export const SERVER_CHANGED = "SERVER_CHANGED";

type Keyed = Pick<IServer, "port" | "rconPort" | "route"> & {
  host?: string | null;
  move?: Pick<IServerMoveMark, "to" | "port" | "routeName"> | null;
};

export function hostIdOf(host: string | null | undefined): string {
  return host || LOCAL_HOST_ID;
}

/** The ports a server's container publishes on its host now. */
export function ownPorts(server: Keyed): PublishedPort[] {
  return publishedPorts({ port: server.port, rconPort: server.rconPort, routed: !!server.route?.name });
}

/**
 * The ports a server gets on the target of a move (its mark): reached by the
 * name the mark keeps there, or by the port the mark picked, or else as it is
 * reached now.
 */
export function portsOnTarget(
  server: Keyed,
  mark: Pick<IServerMoveMark, "port" | "routeName">,
): PublishedPort[] {
  const routed = !!mark.routeName || (mark.port == null && !!server.route?.name);
  return publishedPorts({ port: mark.port ?? server.port, rconPort: server.rconPort, routed });
}

export function keysOn(host: string | null | undefined, ports: readonly PublishedPort[]): string[] {
  const id = hostIdOf(host);
  return [...new Set(ports.map((port) => portKey(id, port)))];
}

/** The keys a move's mark adds: the ports the server gets on its target. */
export function markKeys(server: Keyed, mark: Pick<IServerMoveMark, "to" | "port" | "routeName">): string[] {
  return keysOn(mark.to, portsOnTarget(server, mark));
}

/** Every key a server's record holds a port by: on its host, and on the target of its move. */
export function portKeysOf(server: Keyed): string[] {
  const own = keysOn(server.host, ownPorts(server));
  if (!server.move) return own;
  return [...new Set([...own, ...markKeys(server, server.move)])];
}

/**
 * The filter that finds the record only as it was read: the fields its keys
 * come from. A write with it does nothing (matches no record) when a change
 * came between.
 */
export function keyedAs(server: Keyed): Record<string, unknown> {
  const local = !server.host || server.host === LOCAL_HOST_ID;
  return {
    // A server without a host is on the local one (null also matches "not set").
    host: local ? { $in: [null, LOCAL_HOST_ID] } : server.host,
    port: server.port,
    rconPort: server.rconPort ?? null,
    "route.name": server.route?.name ?? null,
  };
}

/** Whether an error is the database refusing a key of a port another server holds. */
export function isPortKeyTaken(err: unknown): boolean {
  const e = err as { code?: number; keyPattern?: Record<string, unknown>; message?: string } | null;
  return e?.code === 11000 && (!!e.keyPattern?.portKeys || /portKeys/.test(e.message ?? ""));
}

/** The port of the key the database refused, when it says which. */
function refusedPort(err: unknown): number | null {
  const value = (err as { keyValue?: { portKeys?: unknown } } | null)?.keyValue?.portKeys;
  const match = typeof value === "string" ? /:(\d{1,5})\/(?:tcp|udp)$/.exec(value) : null;
  return match ? Number(match[1]) : null;
}

/**
 * The refusal (409, PORT_IN_USE) for a write the database refused because
 * another server holds one of its ports. Says which port, never whose.
 */
export function portTakenRefusal(err: unknown, ports: readonly PublishedPort[] = []): HttpError {
  const port = refusedPort(err) ?? ports[0]?.port;
  return new HttpError(
    409,
    port ? `Port ${port} is already used by another server` : "A port of the server is already used by another server",
    PORT_IN_USE,
  );
}

/** The refusal (409) for a write that found the server changed since it was read. */
export function serverChanged(): HttpError {
  return new HttpError(409, "The server was changed meanwhile; try again", SERVER_CHANGED);
}

type Stored = Keyed & { _id: mongoose.Types.ObjectId; portKeys?: string[]; move?: IServerMoveMark | null };

/** Of `keys`, those another server than `serverId` reserves. */
export async function keysHeldByOthers(
  serverId: string | mongoose.Types.ObjectId,
  keys: readonly string[],
): Promise<string[]> {
  if (keys.length === 0) return [];
  const others = await ServerModel.find({ _id: { $ne: serverId }, portKeys: { $in: [...keys] } })
    .select("portKeys")
    .lean<{ portKeys?: string[] }[]>();
  const held = new Set(others.flatMap((other) => other.portKeys ?? []));
  return keys.filter((key) => held.has(key));
}

/**
 * Of `keys`, those another server than `serverId` publishes too without
 * reserving them: ports the two share from before keys existed (a port given
 * since is checked against every server's settings, see port-check).
 */
export async function keysSharedFromBefore(
  serverId: string | mongoose.Types.ObjectId,
  keys: readonly string[],
): Promise<string[]> {
  if (keys.length === 0) return [];
  const ports = [...new Set(keys.map((key) => Number(/:(\d{1,5})\/(?:tcp|udp)$/.exec(key)?.[1])))];
  const others = await ServerModel.find({
    _id: { $ne: serverId },
    $or: [{ port: { $in: ports } }, { rconPort: { $in: ports } }, { "move.port": { $in: ports } }],
  })
    .select(KEYED_FIELDS)
    .lean<Stored[]>();
  const shared = new Set(
    others.flatMap((other) => portKeysOf(other).filter((key) => !other.portKeys?.includes(key))),
  );
  return keys.filter((key) => shared.has(key));
}

/**
 * The keys a write that changes a server's settings gives it: those of
 * `ports`, what it publishes on its host after the write. A port it gains is
 * always among them (the database refuses the write when another server
 * reserves it). One it has already and does not reserve (another server does,
 * or shares it from before keys existed) stays as it is: a save that does not
 * touch it neither takes it nor is refused over it.
 */
export async function keysForChange(server: Stored, ports: readonly PublishedPort[]): Promise<string[]> {
  const keys = keysOn(server.host, ports);
  const had = new Set(keysOn(server.host, ownPorts(server)));
  const lacking = keys.filter((key) => had.has(key) && !server.portKeys?.includes(key));
  const left = new Set([
    ...(await keysHeldByOthers(server._id, lacking)),
    ...(await keysSharedFromBefore(server._id, lacking)),
  ]);
  return keys.filter((key) => !left.has(key));
}

const numbersOf = (keys: readonly string[]) => keys.map((key) => Number(/:(\d{1,5})\//.exec(key)![1]));

/** The refusal (409, PORT_RESERVED) of a start, by the ports it wants. Says which, never whose. */
function portReservedRefusal(keys: readonly string[]): HttpError {
  const ports = numbersOf(keys);
  return new HttpError(
    409,
    `${ports.length > 1 ? `Ports ${ports.join(", ")} are` : `Port ${ports[0]} is`} reserved by another server ` +
      `on this host: give one of the two another port`,
    PORT_RESERVED,
  );
}

/**
 * The ports of its own that another server of the host reserves, while it
 * does not move: it is not started until one of the two has another port.
 * For its page; nothing is asked of the database for a server that reserves
 * what it publishes.
 */
export async function portsTakenFrom(server: Stored): Promise<number[]> {
  if (server.move) return [];
  const lacking = keysOn(server.host, ownPorts(server)).filter((key) => !server.portKeys?.includes(key));
  return numbersOf(await keysHeldByOthers(server._id, lacking));
}

/**
 * Sees to it, before a server starts, that the ports it is about to publish
 * are its own. One that another server reserves refuses the start (409
 * PORT_RESERVED): the server came back from a move without it, and the port
 * was given to another one meanwhile. One that nobody reserves becomes its
 * own now (a server stored before keys existed); one it shares from before
 * keys existed with another server is left as it is: both start as ever, and
 * Docker says when the other one runs.
 */
export async function reserveForStart(serverId: string | mongoose.Types.ObjectId): Promise<void> {
  // Once more when the record or a key changed between the look and the write.
  for (let attempt = 0; attempt < 3; attempt++) {
    const server = await ServerModel.findById(serverId).select(KEYED_FIELDS).lean<Stored>();
    if (!server) return;
    const lacking = keysOn(server.host, ownPorts(server)).filter((key) => !server.portKeys?.includes(key));
    if (lacking.length === 0) return;
    const held = await keysHeldByOthers(server._id, lacking);
    if (held.length > 0) throw portReservedRefusal(held);
    const shared = new Set(await keysSharedFromBefore(server._id, lacking));
    const free = lacking.filter((key) => !shared.has(key));
    if (free.length === 0) return;
    try {
      const written = await ServerModel.updateOne(asRead(server), { $addToSet: { portKeys: { $each: free } } });
      if (written.matchedCount > 0) return;
    } catch (err) {
      if (!isPortKeyTaken(err)) throw err;
    }
  }
}

/** The filter that finds a server's record only with the ports, the host and the mark it was read with. */
function asRead(server: Stored): Record<string, unknown> {
  return {
    _id: server._id,
    ...keyedAs(server),
    ...(server.move ? { "move.id": server.move.id } : { move: null }),
  };
}

const KEYED_FIELDS = "host port rconPort route move portKeys";

/**
 * How long a step that failed waits before it is tried again: the build of
 * the unique index of the keys, and the keys of a server whose move is over.
 */
export const portRetry = { ms: 30_000 };

interface Retries {
  /** Servers whose keys are to be worked out again. */
  rekeys: Set<string>;
  /** Whether this process built the unique index of the keys. */
  indexBuilt: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  /** The run of assignPortKeys under way: one at a time. */
  assigning: Promise<AssignedKeys> | null;
  /** What assignPortKeys said already: each run while the index is missing finds it again. */
  said?: Set<string>;
}

// On globalThis: Next.js may load this module more than once in one process.
const retries: Retries = ((globalThis as { __aetheraPortRetries?: Retries }).__aetheraPortRetries ??= {
  rekeys: new Set(),
  indexBuilt: false,
  timer: null,
  assigning: null,
  said: new Set(),
});

/** How many different warnings of the keys a process keeps in mind; past that, each is said again. */
const SAID_MAX = 1000;

/** Says a warning of the keys once per process (assignPortKeys runs again every portRetry.ms while the index is missing). */
function warnOnce(line: string): void {
  const said = (retries.said ??= new Set());
  if (said.has(line)) return;
  if (said.size >= SAID_MAX) said.clear();
  said.add(line);
  console.warn(line);
}

const retrySeconds = () => Math.max(1, Math.round(portRetry.ms / 1000));

/** Tries again what failed, after portRetry.ms; one timer for all of it. */
function retryLater(): void {
  if (retries.timer) return;
  retries.timer = setTimeout(() => {
    retries.timer = null;
    void retryNow();
  }, portRetry.ms);
  retries.timer.unref?.();
}

async function retryNow(): Promise<void> {
  // The index first: the run that builds it removes the keys in its way.
  if (!retries.indexBuilt) {
    try {
      await assignPortKeys();
    } catch (err) {
      console.error(`[ports] Setting the servers' port keys failed; tried again in ${retrySeconds()}s:`, err);
      retryLater();
    }
  }
  const ids = [...retries.rekeys];
  retries.rekeys.clear();
  for (const id of ids) await rekeyServer(id);
}

/**
 * Sets a server's keys to what its record holds ports by now: after its
 * move's mark went (and the keys it held on both hosts with it). Nothing
 * while a mark is on: the keys only grow then. A key another server holds,
 * and one of a port another server publishes too from before keys existed, is
 * left out and said in the log.
 *
 * Never fails. When it cannot set the keys (the database away for a moment,
 * the record changing all the time), it is tried again after portRetry.ms,
 * until it can: until then the server holds a port it left, never lacks one
 * it has. A panel that stops before that does it at its next start.
 */
export async function rekeyServer(serverId: string | mongoose.Types.ObjectId): Promise<void> {
  const id = String(serverId);
  try {
    await connectDB();
    for (let attempt = 0; attempt < 3; attempt++) {
      const server = await ServerModel.findById(id).select(KEYED_FIELDS).lean<Stored>();
      if (!server || server.move) return;
      const result = await writeKeys(server, portKeysOf(server));
      if (result !== "changed") return;
    }
    console.warn(`[ports] The ports of server ${id} kept changing; they are set again in ${retrySeconds()}s`);
  } catch (err) {
    console.error(`[ports] The ports of server ${id} could not be set; tried again in ${retrySeconds()}s:`, err);
  }
  retries.rekeys.add(id);
  retryLater();
}

/**
 * The update stage that keeps of a server's keys those on the host it is on
 * (its host, or the local one for none), and those on the hosts in `keep`.
 * It only takes keys away, so another server's key never refuses it.
 */
function keysWhereItIs(keep: readonly string[] = []): Record<string, unknown> {
  const hostNow = { $cond: [{ $in: [{ $ifNull: ["$host", ""] }, ["", LOCAL_HOST_ID]] }, LOCAL_HOST_ID, "$host"] };
  return {
    $set: {
      portKeys: {
        $filter: {
          input: { $ifNull: ["$portKeys", []] },
          cond: { $in: [{ $arrayElemAt: [{ $split: ["$$this", ":"] }, 0] }, [hostNow, ...keep]] },
        },
      },
    },
  };
}

/**
 * Gives free the ports a moving server holds on the host it is not on, once
 * where it stays is decided: called by the move right before it writes its
 * end (moved, failed, reverted, given up), while the mark is still on. So a
 * move never reads as ended while its server still holds the port of the
 * host it left. A switch of the record after it (an end whose write failed,
 * and a move that went on to the other host all the same) adds the keys of
 * where it goes in its own write (see above). `keep`: hosts whose keys stay
 * all the same, until the mark goes: one where a container of the server may
 * still publish them (its removal is owed). A failure is logged; the mark's
 * end (unmark) does the same again.
 */
export async function settleKeys(
  serverId: string | mongoose.Types.ObjectId,
  moveId: string | mongoose.Types.ObjectId,
  keep: readonly string[] = [],
): Promise<void> {
  try {
    await connectDB();
    await ServerModel.updateOne({ _id: serverId, "move.id": moveId }, [keysWhereItIs(keep)], { updatePipeline: true });
  } catch (err) {
    console.error(`[ports] The ports server ${String(serverId)} left could not be given free yet:`, err);
  }
}

/**
 * Takes a move's mark off a server, and in the same write every key it holds
 * on a host it is not on: the moment the mark is gone, its keys are those of
 * where it is, also when settleKeys did not run or failed. The rekey after it
 * adds a key the server lacks (a record from before keys existed) and is
 * tried again when it fails (rekeyServer).
 */
export async function unmark(
  serverId: string | mongoose.Types.ObjectId,
  moveId: string | mongoose.Types.ObjectId,
): Promise<void> {
  await connectDB();
  await ServerModel.updateOne(
    { _id: serverId, "move.id": moveId },
    [keysWhereItIs(), { $unset: "move" }],
    { updatePipeline: true },
  );
  await rekeyServer(serverId);
}

/**
 * Writes the keys a server is to have, pinned to the record as it was read.
 * A key another server holds, and one the two share from before keys
 * existed, is left out (and said).
 */
async function writeKeys(server: Stored, wanted: string[]): Promise<"done" | "changed"> {
  const filter = asRead(server);
  const held = await ServerModel.find({ _id: { $ne: server._id }, portKeys: { $in: wanted } })
    .select("portKeys projectKey identifier")
    .lean<{ portKeys?: string[]; projectKey: string; identifier: string }[]>();
  const others = new Set(held.flatMap((other) => other.portKeys ?? []));
  if (others.size > 0) {
    console.warn(
      `[ports] Server ${String(server._id)} does not reserve ${wanted.filter((key) => others.has(key)).join(", ")}: ` +
        `another server (${held.map((o) => `${o.projectKey}/${o.identifier}`).join(", ")}) has it. Nothing else was changed.`,
    );
  }
  const shared = new Set(
    await keysSharedFromBefore(
      server._id,
      wanted.filter((key) => !others.has(key) && !server.portKeys?.includes(key)),
    ),
  );
  if (shared.size > 0) {
    console.warn(
      `[ports] Server ${String(server._id)} does not reserve ${[...shared].join(", ")}: ` +
        "another server publishes it too, from before ports were reserved. Nothing else was changed.",
    );
  }
  const keys = wanted.filter((key) => !others.has(key) && !shared.has(key));
  if (sameKeys(server.portKeys, keys)) return "done";
  try {
    const result = await ServerModel.updateOne(filter, { $set: { portKeys: keys } });
    return result.matchedCount > 0 ? "done" : "changed";
  } catch (err) {
    // Taken meanwhile: worked out again, without it.
    if (isPortKeyTaken(err)) return "changed";
    throw err;
  }
}

function sameKeys(a: readonly string[] | undefined, b: readonly string[]): boolean {
  const have = a ?? [];
  return have.length === b.length && b.every((key) => have.includes(key));
}

/** The unique index of the keys, as the server model declares it. */
function portIndex(): [Record<string, unknown>, Record<string, unknown>] {
  const declared = ServerModel.schema.indexes() as [Record<string, unknown>, Record<string, unknown>][];
  const found = declared.find(([fields]) => Object.keys(fields).join() === "portKeys");
  if (!found) throw new Error("The server model declares no index of port keys");
  return found;
}

/**
 * Builds the unique index of the keys. Without it the database refuses no
 * port given twice: within one process the lock of a host still keeps two
 * writes apart, between two processes nothing does. A build that fails is
 * said as an error, and tried again (with the keys in its way removed first)
 * after portRetry.ms, until it holds.
 */
async function buildPortIndex(): Promise<boolean> {
  try {
    const [fields, options] = portIndex();
    await ServerModel.collection.createIndex(fields as never, options as never);
    retries.indexBuilt = true;
    return true;
  } catch (err) {
    retries.indexBuilt = false;
    console.error(
      "[ports] The unique index of port keys could not be built: until it is, the database does not refuse " +
        `a port given to two servers by two panel processes. Tried again in ${retrySeconds()}s:`,
      err,
    );
    retryLater();
    return false;
  }
}

export interface AssignedKeys {
  assigned: number;
  shared: string[];
  /** Whether the unique index of the keys holds after the run. */
  indexed: boolean;
}

/**
 * Gives each stored server the keys of the ports it publishes. Run when the
 * panel starts: it brings servers stored before keys existed under the
 * index, and puts right keys a process that stopped between two writes left.
 * Run again while the index could not be built, until it is.
 *
 * A key is never taken from the server that holds it. A key two servers hold
 * (written while the index was missing) stays with one of them: one that
 * moves, else the last read. A port that two servers without its key both
 * publish on a host (they shared it from before the check) is reserved by
 * neither: both are said in the log, nothing is changed, and the first of
 * them to be the only one gets it at a later run. A server that moves keeps
 * the keys it has, and gets those it lacks.
 *
 * Order: the keys that go are removed first, then the index is built (no key
 * held twice is in its way any more), then the keys that are missing are
 * added, under the index.
 */
export function assignPortKeys(): Promise<AssignedKeys> {
  return (retries.assigning ??= assignNow().finally(() => {
    retries.assigning = null;
  }));
}

async function assignNow(): Promise<AssignedKeys> {
  await connectDB();

  const servers = await ServerModel.find({}).select(KEYED_FIELDS).lean<Stored[]>();
  const wantedOf = (server: Stored) =>
    server.move ? [...new Set([...(server.portKeys ?? []), ...portKeysOf(server)])] : portKeysOf(server);

  // Which servers want a key, and which holds it now: of two, one that moves,
  // and of two that move the one on the key's host now (placed there, its
  // container may run on it), whatever order they were read in.
  const rank = (server: Stored, key: string) =>
    !server.move ? 0 : key.startsWith(`${hostIdOf(server.host)}:`) ? 2 : 1;
  const wanting = new Map<string, Stored[]>();
  const holder = new Map<string, Stored>();
  for (const server of servers) {
    for (const key of wantedOf(server)) wanting.set(key, [...(wanting.get(key) ?? []), server]);
    for (const key of server.portKeys ?? []) {
      const now = holder.get(key);
      if (!now || rank(server, key) >= rank(now, key)) holder.set(key, server);
    }
  }
  const shared: string[] = [];
  for (const [key, list] of wanting) {
    if (list.length < 2 || holder.has(key)) continue;
    shared.push(key);
    warnOnce(
      `[ports] ${key} is published by more than one server: ${list.map((s) => String(s._id)).join(", ")}. ` +
        "None of them reserves it until only one is left; nothing was changed.",
    );
  }

  // What each server gets: what it wants, but no key another holds or two want.
  const want = new Map<string, string[]>();
  for (const server of servers) {
    const wanted = wantedOf(server);
    const another = wanted.filter((key) => holder.has(key) && holder.get(key) !== server);
    if (another.length > 0) {
      warnOnce(
        `[ports] Server ${String(server._id)} does not reserve ${another.join(", ")}: another server has it. Nothing else was changed.`,
      );
    }
    want.set(
      String(server._id),
      wanted.filter((key) => !shared.includes(key) && !another.includes(key)),
    );
  }

  // First every key that goes, so none is in the way of the index or of one
  // that is added. Pinned to the record as read: one changed meanwhile keeps
  // the keys of that change. A server that moves gives up only a key another
  // server holds (it keeps what it has, wantedOf): two marks that hold one
  // key would keep the index from being built until one of the moves ended.
  for (const server of servers) {
    const keys = want.get(String(server._id))!;
    const gone = (server.portKeys ?? []).filter((key) => !keys.includes(key));
    if (gone.length === 0) continue;
    try {
      await ServerModel.updateOne(
        { _id: server._id, ...(server.move ? { "move.id": server.move.id } : { move: null }), ...keyedAs(server) },
        { $pull: { portKeys: { $in: gone } } },
      );
    } catch (err) {
      console.error(`[ports] The ports of server ${String(server._id)} could not be set:`, err);
    }
  }

  const indexed = await buildPortIndex();

  let assigned = 0;
  for (const server of servers) {
    const keys = want.get(String(server._id))!;
    const missing = keys.filter((key) => !(server.portKeys ?? []).includes(key));
    if (missing.length === 0) continue;
    try {
      // Pinned to the record as read: one changed meanwhile has its keys from that change.
      const result = await ServerModel.updateOne(
        {
          _id: server._id,
          ...keyedAs(server),
          ...(server.move ? { "move.id": server.move.id } : { move: null }),
        },
        { $addToSet: { portKeys: { $each: missing } } },
      );
      if (result.modifiedCount > 0) assigned++;
    } catch (err) {
      if (isPortKeyTaken(err)) {
        console.warn(`[ports] A port of server ${String(server._id)} was reserved by another server meanwhile; it is tried again at the next start`);
      } else {
        console.error(`[ports] The ports of server ${String(server._id)} could not be set:`, err);
      }
    }
  }
  return { assigned, shared, indexed };
}
