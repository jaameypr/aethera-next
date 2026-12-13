import os from "node:os";
import { HostError, type HostErrorCode } from "../errors";
import { ProtocolError } from "../protocol/check";
import {
  parsePortSpec,
  parseRestCall,
  type PortList,
  type PortSpec,
  type RestAnswer,
} from "../protocol/cloudnet";
import { PROTOCOL, type CloudnetOrderType, type SHARED_ORDERS } from "../protocol/messages";
import { takeAnnouncement } from "../runner/announce";
import type { OrderFn } from "../runner/order-handler";
import type { StateStore } from "../runner/state";
import { RUNNER_VERSION } from "../runner/version";
import type { CloudnetConfig } from "./config";
import type { HelperAnswer, HelperRequest } from "./helper/request";
import { capacity, hostMetrics } from "./metrics";
import { isFixed, isReserved, problemMessage } from "./port-rules";
import type { RestRelay } from "./rest";

/**
 * What a CloudNet runner does with each order of its role (messages.ts,
 * ordersFor("cloudnet")): the shared node orders, and CloudNet's. Nothing
 * here reaches the machine but through the REST relay (CloudNet's own API on
 * 127.0.0.1) and the root helper (ports, restart). The port orders check
 * the rules that need no book first, for a good error without a trip to the
 * helper; the helper checks them all again and is the boundary.
 */

type CloudnetRunnerOrder = (typeof SHARED_ORDERS)[number] | CloudnetOrderType;

/** The codes the helper names that the panel reads as they are; any other becomes a message. */
const HELPER_CODES = new Set<HostErrorCode>([
  "RESERVED_PORT",
  "FIXED_PORT",
  "NOT_OPENED",
  "TOO_MANY_PORTS",
  "HELPER_UNREACHABLE",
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

function fromHelper(answer: { code: string; message: string }): Error {
  if (HELPER_CODES.has(answer.code as HostErrorCode)) return new HostError(answer.code as HostErrorCode, answer.message);
  // A plain error: the panel is told its message (HOST_MESSAGE).
  return new Error(answer.message);
}

export function createCloudnetHandlers(d: {
  config: CloudnetConfig;
  relay: Pick<RestRelay, "call">;
  /** One request to the root helper (helper-client.ts). */
  helper: (r: HelperRequest) => Promise<HelperAnswer>;
  /** The runner's state: where an address the panel announces is kept. */
  store: StateStore;
  log?: (line: string) => void;
}): Record<CloudnetRunnerOrder, OrderFn> {
  const { config } = d;

  // One request to the helper at a time: it reads and writes its port book
  // whole, and two at once could each miss the other's port.
  let queue: Promise<unknown> = Promise.resolve();
  async function ask(r: HelperRequest): Promise<HelperAnswer & { ok: true }> {
    const answered = queue.then(() => d.helper(r));
    queue = answered.catch(() => {});
    const answer = await answered;
    if (!answer.ok) throw fromHelper(answer);
    return answer;
  }

  async function ports(r: HelperRequest): Promise<PortList> {
    const answer = await ask(r);
    if (!answer.ports) throw new Error("The CloudNet helper answered without the ports");
    return answer.ports;
  }

  function spec(a: unknown): PortSpec {
    return checked(() => parsePortSpec(a));
  }

  return {
    "node.version": async (a) => {
      args(a);
      return { version: RUNNER_VERSION, protocol: PROTOCOL, cloudnetVersion: config.cloudnetVersion };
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

    "cloudnet.rest": async (a): Promise<RestAnswer> => d.relay.call(checked(() => parseRestCall(a))),
    "cloudnet.hostMetrics": async (a) => {
      args(a);
      return hostMetrics(config.cloudnetDir);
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
      return ports({ verb: "ports" });
    },
    "cloudnet.openPort": async (a) => {
      const s = spec(a);
      if (isReserved(s, config)) throw new HostError("RESERVED_PORT", problemMessage("RESERVED_PORT", s));
      const list = await ports({ verb: "openPort", port: s.port, proto: s.proto });
      d.log?.(`Port ${s.port}/${s.proto} is open, on the panel's order.`);
      return list;
    },
    "cloudnet.closePort": async (a) => {
      const s = spec(a);
      if (isFixed(s, config)) throw new HostError("FIXED_PORT", problemMessage("FIXED_PORT", s));
      const list = await ports({ verb: "closePort", port: s.port, proto: s.proto });
      d.log?.(`Port ${s.port}/${s.proto} is closed, on the panel's order.`);
      return list;
    },
  };
}
