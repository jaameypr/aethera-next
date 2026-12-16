import os from "node:os";
import { HELPER_NOT_SENT_TEXT, HostError, type HostErrorCode } from "../errors";
import { ProtocolError } from "../protocol/check";
import {
  parseBulkDownload,
  parseBulkUpload,
  parsePortSpec,
  parseRestCall,
  type PortList,
  type PortSpec,
  type RestAnswer,
  type RestCall,
} from "../protocol/cloudnet";
import type { CloudnetFilesOrderType } from "../protocol/cloudnet-files";
import { parseCloudnetUpdateOrder } from "../protocol/cloudnet-releases";
import { parseClusterConfigOrder, parseWireguardOrder, type ClusterStatus } from "../protocol/cluster";
import { PROTOCOL, type CloudnetOrderType, type SHARED_ORDERS, type UpdateFailed } from "../protocol/messages";
import { parseReleasePin, type ReleaseManifest } from "../protocol/release";
import { compareVersions } from "../protocol/semver";
import { takeAnnouncement } from "../runner/announce";
import type { OrderFn } from "../runner/order-handler";
import type { StateStore } from "../runner/state";
import { RUNNER_VERSION } from "../runner/version";
import type { CloudnetBulk } from "./bulk";
import type { CloudnetUpdates } from "./cloudnet-update";
import type { CloudnetConfig } from "./config";
import { askLimits, type HelperCall } from "./helper-client";
import { HELPER_UPDATE_RUNTIME_MAX_MS, helperRuntimeMaxMs, type HelperAnswer, type HelperRequest } from "./helper/request";
import type { LastUpdate } from "./helper/update";
import { capacity, hostMetrics, localPortUse, unitMemory, wallsState } from "./metrics";
import { firewallNotOurs, isFixed, isReserved, problemMessage } from "./port-rules";
import type { RestRelay } from "./rest";

/**
 * What a CloudNet runner does with each order of its role (messages.ts,
 * ordersFor("cloudnet")): the shared node orders, and CloudNet's. Nothing
 * here reaches the machine but through the REST relay (CloudNet's own API on
 * 127.0.0.1) and the root helper (ports, restart, the runner's update). The
 * port orders check the rules that need no book first, for a good error
 * without a trip to the helper; the helper checks them all again and is the
 * boundary.
 */

type CloudnetRunnerOrder = (typeof SHARED_ORDERS)[number] | CloudnetOrderType;

/** The codes the helper names that the panel reads as they are; any other becomes a message. */
const HELPER_CODES = new Set<HostErrorCode>([
  "RESERVED_PORT",
  "FIXED_PORT",
  "NOT_OPENED",
  "TOO_MANY_PORTS",
  "OPEN_OUTSIDE_PANEL",
  "FIREWALL_NOT_OURS",
  "HELPER_UNREACHABLE",
  "UPDATE_REFUSED",
  "RANGE_TAKEN",
  "REFUSED",
]);

function refuse(message: string): never {
  throw new HostError("REFUSED", message);
}

/** The arguments of an order: an object with exactly these fields. */
function args(value: unknown, required: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("The arguments are not an object");
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) if (!required.includes(key)) refuse(`This order does not take "${key.slice(0, 64)}"`);
  for (const key of required) if (!(key in o)) refuse(`This order needs "${key}"`);
  return o;
}

/** What `parse` makes of the panel's arguments; a malformed one is refused (REFUSED), a HostError stays. */
function checked<T>(parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    if (err instanceof ProtocolError) refuse(err.message);
    throw err;
  }
}

/** Whether `p` settled within `ms`. */
function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(0, ms));
    p.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

function fromHelper(answer: { code: string; message: string }): Error {
  if (HELPER_CODES.has(answer.code as HostErrorCode)) return new HostError(answer.code as HostErrorCode, answer.message);
  // A plain error: the panel is told its message (HOST_MESSAGE).
  return new Error(answer.message);
}

export function createCloudnetHandlers(d: {
  config: CloudnetConfig;
  relay: Pick<RestRelay, "call">;
  /** The files of templates, as bytes (bulk.ts). */
  bulk: Pick<CloudnetBulk, "upload" | "download">;
  /** One request to the root helper within `totalMs` (helper-client.ts askHelper). */
  helper: (r: HelperRequest, o: { totalMs: number }) => Promise<HelperCall>;
  /** The runner's state: where an address the panel announces is kept. */
  store: StateStore;
  /** Downloads and checks the build `pin` names, then calls `install` (update.ts, fetchUpdate). */
  update: (pin: ReleaseManifest, install: () => Promise<void>) => Promise<void>;
  /** How the helper says the last update ended (helper/update.ts, readLastUpdate). */
  lastUpdate: () => Promise<LastUpdate | null>;
  /** What is done with the files and backups of static services (files/handlers.ts, backups/handlers.ts). */
  disk: Record<CloudnetFilesOrderType, OrderFn>;
  /**
   * A backup is made or restored now: an update waits for another time, as
   * it ends this process, or CloudNet with the service. One that begins is
   * in this the moment its order is taken.
   */
  diskBusy: () => boolean;
  /** Updates of CloudNet itself (cloudnet-update.ts); `install` asks the helper. Refused without it. */
  cloudnetUpdates?: (
    install: (order: { id: string; version: string }) => Promise<void>,
    diskBusy: () => boolean,
  ) => Pick<CloudnetUpdates, "start" | "state" | "underWay" | "downloading">;
  /** CloudNet's version by root's record, which an update changes while this runs; the config's when not given. */
  cloudnetVersion?: () => Promise<string>;
  log?: (line: string) => void;
}): Record<CloudnetRunnerOrder, OrderFn> {
  const { config } = d;

  // One request to the helper at a time, and the next only once the
  // connection of the one before is closed: a helper the runner stopped
  // waiting for still finishes its work (and its port book) first. That
  // hold ends after the most a helper runs for its verb (90 s, an update
  // 300 s), when it has been ended. A request waits for its turn within its
  // own time (askLimits: 40 s, an update 90 s), so the panel always hears
  // back first, and goes out only with enough of it left: otherwise it is
  // refused unsent, so its outcome is known (nothing changed).
  let free: Promise<void> = Promise.resolve();
  const notSent = () => new HostError("HELPER_BUSY", HELPER_NOT_SENT_TEXT);
  async function ask(r: HelperRequest): Promise<HelperAnswer & { ok: true }> {
    const { maxMs, sendMinMs } = askLimits(r);
    const until = Date.now() + maxMs;
    const before = free;
    let done!: () => void;
    free = new Promise<void>((resolve) => (done = resolve));
    if (!(await within(before, until - Date.now()))) {
      // Not sent: the one after waits for the one before, as this one did.
      void before.then(done);
      throw notSent();
    }
    if (until - Date.now() < sendMinMs) {
      // Its turn came too late to be carried out within its time: not sent, and the next one's turn.
      done();
      throw notSent();
    }
    let call: HelperCall;
    try {
      call = await d.helper(r, { totalMs: Math.max(1, until - Date.now()) });
    } catch (err) {
      done();
      throw err;
    }
    // An update goes on after its answer: the helper restarts this runner.
    const ended = r.verb === "update" && call.answer.ok ? new Promise<void>(() => {}) : call.closed;
    void within(ended, helperRuntimeMaxMs(r)).then(done);
    if (!call.answer.ok) throw fromHelper(call.answer);
    return call.answer;
  }

  async function ports(r: HelperRequest): Promise<PortList> {
    const answer = await ask(r);
    if (!answer.ports) throw new Error("The CloudNet helper answered without the ports");
    return answer.ports;
  }

  async function cluster(r: HelperRequest): Promise<ClusterStatus> {
    const answer = await ask(r);
    if (!answer.cluster) throw new Error("The CloudNet helper answered without the cluster");
    return answer.cluster;
  }

  // One update at a time, from its download on. Once the helper carries one
  // out it ends this process; should it not, it has given up after its time.
  let updating = false;
  async function update(pin: ReleaseManifest): Promise<{ state: "updating" }> {
    if (updating) throw new HostError("UPDATE_REFUSED", "An update of this runner is under way");
    if (d.diskBusy()) {
      throw new HostError("UPDATE_REFUSED", "A backup is being made or restored on this node: update the runner once that is done");
    }
    updating = true;
    try {
      await d.update(pin, async () => {
        const answer = await ask({ verb: "update", version: pin.version });
        if (answer.state !== "updating") throw new Error("The CloudNet helper did not say it updates the runner");
      });
    } catch (err) {
      updating = false;
      throw err;
    }
    setTimeout(() => (updating = false), HELPER_UPDATE_RUNTIME_MAX_MS).unref();
    d.log?.(`The runner is updated to ${pin.version} and restarts, on the panel's order.`);
    return { state: "updating" };
  }

  /** The last update, when it failed and there is none since: none under way, and this runner is not that version by now. */
  async function updateFailed(): Promise<UpdateFailed | null> {
    if (updating) return null;
    const last = await d.lastUpdate().catch(() => null);
    if (!last || last.ok || (compareVersions(last.version, RUNNER_VERSION) ?? 0) <= 0) return null;
    return { version: last.version, error: last.reason };
  }

  function spec(a: unknown): PortSpec {
    return checked(() => parsePortSpec(a));
  }

  /**
   * The panel's REST call, checked here as well: a path the relay does not
   * take, and a command of the REST module (defence in depth, isRestCommand),
   * are refused whatever the panel let through, and the refusal is in this
   * node's journal: its reason, as one plain line, and never the command
   * itself.
   */
  function restCall<T>(parse: (value: unknown) => T, a: unknown): T {
    try {
      return checked(() => parse(a));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      d.log?.(`Refused a REST call of the panel: ${reason.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?").slice(0, 200)}`);
      throw err;
    }
  }

  const cloudnetUpdates = d.cloudnetUpdates?.(async ({ id, version }) => {
    const answer = await ask({ verb: "updateCloudnet", id, version });
    if (answer.state !== "updating") throw new Error("The CloudNet helper did not say it updates CloudNet");
  }, d.diskBusy);

  /** A backup or a restore: none begins while CloudNet or this runner is updated, which would stop it halfway. */
  function notWhileUpdated(begin: OrderFn): OrderFn {
    return async (...a) => {
      const underWay = await cloudnetUpdates?.underWay();
      // From here on nothing is waited for until the job has begun (diskBusy): an update may begin any moment, too.
      if (underWay || cloudnetUpdates?.downloading || updating) {
        throw new HostError("NODE_UPDATING", "CloudNet or the runner of this node is being updated: try again once that is done");
      }
      return begin(...a);
    };
  }

  return {
    "node.version": async (a) => {
      args(a);
      const failed = await updateFailed();
      return {
        version: RUNNER_VERSION,
        protocol: PROTOCOL,
        cloudnetVersion: (await d.cloudnetVersion?.()) ?? config.cloudnetVersion,
        ...(failed ? { updateFailed: failed } : {}),
      };
    },
    "node.capacity": async (a) => {
      args(a);
      return capacity(config.cloudnetDir);
    },
    "node.uptime": async (a) => {
      args(a);
      return { uptimeSeconds: Math.floor(os.uptime()) };
    },
    "node.announce": async (a) => {
      const o = args(a, ["announcement"]);
      await takeAnnouncement(d.store, o.announcement, d.log);
    },

    "cloudnet.rest": async (a): Promise<RestAnswer> => d.relay.call(restCall<RestCall>(parseRestCall, a)),
    "cloudnet.restUpload": async (a) => d.bulk.upload(restCall(parseBulkUpload, a)),
    "cloudnet.restDownload": async (a) => d.bulk.download(restCall(parseBulkDownload, a)),
    "cloudnet.hostMetrics": async (a) => {
      args(a);
      const machine = await hostMetrics(config.cloudnetDir);
      if (!config.local) return machine;
      const [ceiling, walls] = await Promise.all([unitMemory(), wallsState()]);
      return { ...machine, ...(ceiling ? { ceiling } : {}), walls };
    },
    "cloudnet.restart": async (a) => {
      args(a);
      const answer = await ask({ verb: "restart" });
      if (answer.state !== "restarting") throw new Error("The CloudNet helper did not say CloudNet restarts");
      d.log?.("CloudNet restarts, on the panel's order.");
      return { state: "restarting" };
    },
    "cloudnet.ports": async (a) => {
      args(a);
      const list = await ports({ verb: "ports" });
      return config.local ? { ...list, local: await localPortUse(config, config.local) } : list;
    },
    "cloudnet.openPort": async (a) => {
      const s = spec(a);
      if (firewallNotOurs(config)) throw new HostError("FIREWALL_NOT_OURS", problemMessage("FIREWALL_NOT_OURS", s));
      if (isReserved(s, config)) throw new HostError("RESERVED_PORT", problemMessage("RESERVED_PORT", s));
      const list = await ports({ verb: "openPort", port: s.port, proto: s.proto });
      d.log?.(`Port ${s.port}/${s.proto} is open, on the panel's order.`);
      return list;
    },
    "cloudnet.closePort": async (a) => {
      const s = spec(a);
      if (firewallNotOurs(config)) throw new HostError("FIREWALL_NOT_OURS", problemMessage("FIREWALL_NOT_OURS", s));
      if (isFixed(s, config)) throw new HostError("FIXED_PORT", problemMessage("FIXED_PORT", s));
      const list = await ports({ verb: "closePort", port: s.port, proto: s.proto });
      d.log?.(`Port ${s.port}/${s.proto} is closed, on the panel's order.`);
      return list;
    },
    "cloudnet.update": async (a) => update(checked(() => parseReleasePin(a))),
    ...d.disk,
    "cloudnet.backups.create": notWhileUpdated(d.disk["cloudnet.backups.create"]),
    "cloudnet.backups.restore": notWhileUpdated(d.disk["cloudnet.backups.restore"]),
    "cloudnet.updateCloudnet": async (a) => {
      const order = checked(() => parseCloudnetUpdateOrder(a));
      if (!cloudnetUpdates) refuse("This runner does not update CloudNet");
      return cloudnetUpdates.start(order);
    },
    "cloudnet.updateState": async (a) => {
      args(a);
      if (!cloudnetUpdates) refuse("This runner does not update CloudNet");
      return cloudnetUpdates.state();
    },

    // A network over several machines: the helper checks each of these again (helper/cluster.ts).
    "cloudnet.cluster": async (a) => {
      args(a);
      return cluster({ verb: "cluster" });
    },
    "cloudnet.wireguard": async (a) => {
      const spec = checked(() => parseWireguardOrder(a));
      if (spec && "keep" in spec) {
        const status = await cluster({ verb: "wireguardKeep", peers: spec.keep });
        d.log?.(`WireGuard has no peer but ${spec.keep.length} named one(s), on the panel's order.`);
        return status;
      }
      const status = await cluster(spec ? { verb: "wireguard", ...spec } : { verb: "wireguardOff" });
      d.log?.(
        spec
          ? `WireGuard is set to ${spec.address} with ${spec.peers.length} peer(s), on the panel's order.`
          : "WireGuard is off, on the panel's order.",
      );
      return status;
    },
    "cloudnet.clusterConfig": async (a) => {
      const spec = checked(() => parseClusterConfigOrder(a));
      // A node that joins takes the cluster's game modes: one whose service is stopped for a restore might be gone then.
      // A restart alone needs no such care: the backups' journal brings a service that met one to its end.
      if (spec?.restart && d.diskBusy()) {
        throw new HostError("BACKUP_BUSY", "A backup is being made or restored on this node: try again once that is done");
      }
      const answer = await ask(spec ? { verb: "clusterConfig", ...spec } : { verb: "clusterLocal" });
      if (answer.state !== "restarting" && answer.state !== "saved") {
        throw new Error("The CloudNet helper did not say what became of CloudNet's config");
      }
      d.log?.(
        `CloudNet's cluster is set to ${spec ? `${spec.nodes.length} other node(s)` : "none"}` +
          `${answer.state === "restarting" ? ", and CloudNet restarts" : ""}, on the panel's order.`,
      );
      return { state: answer.state };
    },
    "cloudnet.stop": async (a) => {
      args(a);
      const answer = await ask({ verb: "stopCloudnet" });
      if (answer.state !== "stopping") throw new Error("The CloudNet helper did not say CloudNet stops");
      d.log?.("CloudNet stops and stays off, on the panel's order.");
      return { state: "stopping" };
    },
  };
}
