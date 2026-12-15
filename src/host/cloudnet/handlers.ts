import os from "node:os";
import { HostError, type HostErrorCode } from "../errors";
import { ProtocolError } from "../protocol/check";
import {
  parsePortSpec,
  parseRestCall,
  type PortList,
  type PortSpec,
  type RestAnswer,
  type RestCall,
} from "../protocol/cloudnet";
import { PROTOCOL, type CloudnetOrderType, type SHARED_ORDERS } from "../protocol/messages";
import { takeAnnouncement } from "../runner/announce";
import type { OrderFn } from "../runner/order-handler";
import type { StateStore } from "../runner/state";
import { RUNNER_VERSION } from "../runner/version";
import type { CloudnetConfig } from "./config";
import { HELPER_ASK_MAX_MS, HELPER_SEND_MIN_MS, type HelperCall } from "./helper-client";
import { HELPER_RUNTIME_MAX_MS, type HelperAnswer, type HelperRequest } from "./helper/request";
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
  "OPEN_OUTSIDE_PANEL",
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
  /** One request to the root helper within `totalMs` (helper-client.ts askHelper). */
  helper: (r: HelperRequest, o: { totalMs: number }) => Promise<HelperCall>;
  /** The runner's state: where an address the panel announces is kept. */
  store: StateStore;
  log?: (line: string) => void;
}): Record<CloudnetRunnerOrder, OrderFn> {
  const { config } = d;

  // One request to the helper at a time, and the next only once the
  // connection of the one before is closed: a helper the runner stopped
  // waiting for still finishes its work (and its port book) first. That
  // hold ends after HELPER_RUNTIME_MAX_MS at the latest, when systemd has
  // ended the helper. A request waits for its turn within its own
  // HELPER_ASK_MAX_MS, so the panel (60 s) always hears back first, and
  // goes out only with HELPER_SEND_MIN_MS of it left: otherwise it is
  // refused unsent, so its outcome is known (nothing changed).
  let free: Promise<void> = Promise.resolve();
  const notSent = () =>
    new HostError("HELPER_UNREACHABLE", "The CloudNet helper is still at work on an earlier request, so this one was not sent: try again in a minute");
  async function ask(r: HelperRequest): Promise<HelperAnswer & { ok: true }> {
    const until = Date.now() + HELPER_ASK_MAX_MS;
    const before = free;
    let done!: () => void;
    free = new Promise<void>((resolve) => (done = resolve));
    if (!(await within(before, until - Date.now()))) {
      // Not sent: the one after waits for the one before, as this one did.
      void before.then(done);
      throw notSent();
    }
    if (until - Date.now() < HELPER_SEND_MIN_MS) {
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
    void within(call.closed, HELPER_RUNTIME_MAX_MS).then(done);
    if (!call.answer.ok) throw fromHelper(call.answer);
    return call.answer;
  }

  async function ports(r: HelperRequest): Promise<PortList> {
    const answer = await ask(r);
    if (!answer.ports) throw new Error("The CloudNet helper answered without the ports");
    return answer.ports;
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
  function restCall(a: unknown): RestCall {
    try {
      return checked(() => parseRestCall(a));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      d.log?.(`Refused a REST call of the panel: ${reason.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?").slice(0, 200)}`);
      throw err;
    }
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

    "cloudnet.rest": async (a): Promise<RestAnswer> => d.relay.call(restCall(a)),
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
