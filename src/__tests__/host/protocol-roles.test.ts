import { describe, it, expect } from "vitest";
import { b64url } from "@/host/protocol/codec";
import { generateKeyPair, signBytes } from "@/host/protocol/keys";
import {
  ANSWER_MAX_BYTES,
  CLOUDNET_ORDERS,
  FIREWALL_PROTOCOL,
  NODE_ROLES,
  ORDER_RESULTS,
  ORDER_TIMEOUT_MS,
  ORDER_TYPES,
  PROTOCOL,
  PROTOCOL_MIN,
  ROUTING_PROTOCOL,
  SHARED_ORDERS,
  TRANSFER_ORDER_TIMEOUT_MS,
  answerMaxBytes,
  orderTimeoutMs,
  ordersFor,
  parseEnrollRequest,
  parseVersion,
} from "@/host/protocol/messages";
import {
  parseHostMetrics,
  parsePortList,
  parseRestAnswer,
  parseRestartAnswer,
  parseUpdatingAnswer,
} from "@/host/protocol/cloudnet";
import { parseClusterConfigAnswer, parseClusterStatus, parseStoppingAnswer } from "@/host/protocol/cluster";

// A node has one role: it runs servers (Docker) or CloudNet. Every order
// belongs to exactly one role, or to both for the few that are about the
// node itself; a runner of one role refuses an order of the other.

const key = generateKeyPair();
const base = {
  token: b64url(new Uint8Array(32)),
  publicKey: key.publicKey,
  proof: signBytes(key.privateKeyPem, new Uint8Array([1])),
  runnerVersion: "1.2.0",
};

describe("the roles of a node", () => {
  it("are servers and cloudnet", () => {
    expect([...NODE_ROLES]).toEqual(["servers", "cloudnet"]);
  });

  it("splits every order into exactly one role, or both for the shared ones", () => {
    const servers = ordersFor("servers"), cloudnet = ordersFor("cloudnet");
    for (const t of ORDER_TYPES) expect(servers.has(t) || cloudnet.has(t)).toBe(true);
    for (const t of SHARED_ORDERS) expect(servers.has(t) && cloudnet.has(t)).toBe(true);
    for (const t of CLOUDNET_ORDERS) expect(servers.has(t)).toBe(false);
    expect([...cloudnet].sort()).toEqual([...SHARED_ORDERS, ...CLOUDNET_ORDERS].sort());
    expect(cloudnet.has("containers.deploy")).toBe(false);
    expect(cloudnet.has("node.update")).toBe(false);
    // A servers order (#118): whether a runner hardens its servers' containers.
    expect(cloudnet.has("node.hardening")).toBe(false);
  });

  it("names the shared and the CloudNet orders exactly, all of them in the list", () => {
    expect([...SHARED_ORDERS]).toEqual(["node.version", "node.capacity", "node.uptime", "node.announce"]);
    expect([...CLOUDNET_ORDERS]).toEqual([
      "cloudnet.rest",
      "cloudnet.restUpload",
      "cloudnet.restDownload",
      "cloudnet.hostMetrics",
      "cloudnet.restart",
      "cloudnet.ports",
      "cloudnet.openPort",
      "cloudnet.closePort",
      "cloudnet.update",
      "cloudnet.files.list",
      "cloudnet.files.read",
      "cloudnet.files.write",
      "cloudnet.files.mkdir",
      "cloudnet.files.rename",
      "cloudnet.files.remove",
      "cloudnet.files.upload",
      "cloudnet.files.download",
      "cloudnet.files.links",
      "cloudnet.backups.create",
      "cloudnet.backups.list",
      "cloudnet.backups.restore",
      "cloudnet.backups.remove",
      "cloudnet.backups.download",
      "cloudnet.updateCloudnet",
      "cloudnet.updateState",
      "cloudnet.cluster",
      "cloudnet.wireguard",
      "cloudnet.clusterConfig",
      "cloudnet.stop",
    ]);
    for (const t of [...SHARED_ORDERS, ...CLOUDNET_ORDERS]) expect(ORDER_TYPES).toContain(t);
    expect(new Set(ORDER_TYPES).size).toBe(ORDER_TYPES.length);
  });

  it("gives the servers role every order but CloudNet's, the firewall's and node.update among them", () => {
    const servers = ordersFor("servers");
    expect(servers.size).toBe(ORDER_TYPES.length - CLOUDNET_ORDERS.length);
    for (const t of ["firewall.status", "node.update", "node.autonomy", "node.hardening", "routing.apply", "transfer.checksumArchive"] as const) {
      expect(servers.has(t), t).toBe(true);
    }
  });

  it("hands out a set of its own each time: changing one changes no other", () => {
    const one = ordersFor("cloudnet") as Set<string>;
    one.add("containers.deploy");
    expect(ordersFor("cloudnet").has("containers.deploy")).toBe(false);
  });

  it("refuses a role it does not know", () => {
    expect(() => ordersFor("admin" as never)).toThrow();
  });

  it("puts the CloudNet orders before the transfer orders, which stay last", () => {
    const firstTransfer = ORDER_TYPES.findIndex((t) => t.startsWith("transfer."));
    for (const t of CLOUDNET_ORDERS) expect(ORDER_TYPES.indexOf(t)).toBeLessThan(firstTransfer);
    expect(ORDER_TYPES.slice(firstTransfer).every((t) => t.startsWith("transfer."))).toBe(true);
  });

  it("has no order that runs a command", () => {
    expect(ORDER_TYPES.some((t) => /(^|\.)(exec|shell|run|command|spawn|script)\b/i.test(t))).toBe(false);
  });
});

describe("enrolling with a role", () => {
  it("reads a role from an enroll request, servers when none", () => {
    expect(parseEnrollRequest(base).role).toBe("servers");
    expect(parseEnrollRequest({ ...base, role: "servers" }).role).toBe("servers");
    expect(parseEnrollRequest({ ...base, role: "cloudnet" }).role).toBe("cloudnet");
    expect(() => parseEnrollRequest({ ...base, role: "admin" })).toThrow();
    expect(() => parseEnrollRequest({ ...base, role: "Cloudnet" })).toThrow();
    expect(() => parseEnrollRequest({ ...base, role: null })).toThrow();
    expect(() => parseEnrollRequest({ ...base, role: ["cloudnet"] })).toThrow();
  });
});

describe("a CloudNet runner's version", () => {
  it("may say which CloudNet it runs: printable, 1 to 64 characters", () => {
    expect(parseVersion({ version: "1.4.0", protocol: 5, cloudnetVersion: "4.0.0-RC17" })).toEqual({
      version: "1.4.0",
      protocol: 5,
      cloudnetVersion: "4.0.0-RC17",
    });
    expect(parseVersion({ version: "1.4.0", cloudnetVersion: "x".repeat(64) }).cloudnetVersion).toHaveLength(64);
    expect(parseVersion({ version: "1.4.0" })).not.toHaveProperty("cloudnetVersion");
    for (const bad of ["", "x".repeat(65), "4.0\n0", "4.0\u0000", "‮4.0", 4, null]) {
      expect(() => parseVersion({ version: "1.4.0", cloudnetVersion: bad }), JSON.stringify(bad)).toThrow();
    }
  });
});

describe("the CloudNet orders' answers and timeouts", () => {
  it("checks each answer with its parser", () => {
    expect(ORDER_RESULTS["cloudnet.rest"]).toBe(parseRestAnswer);
    expect(ORDER_RESULTS["cloudnet.hostMetrics"]).toBe(parseHostMetrics);
    expect(ORDER_RESULTS["cloudnet.restart"]).toBe(parseRestartAnswer);
    expect(ORDER_RESULTS["cloudnet.ports"]).toBe(parsePortList);
    expect(ORDER_RESULTS["cloudnet.openPort"]).toBe(parsePortList);
    expect(ORDER_RESULTS["cloudnet.closePort"]).toBe(parsePortList);
    expect(ORDER_RESULTS["cloudnet.update"]).toBe(parseUpdatingAnswer);
    expect(ORDER_RESULTS["cloudnet.cluster"]).toBe(parseClusterStatus);
    expect(ORDER_RESULTS["cloudnet.wireguard"]).toBe(parseClusterStatus);
    expect(ORDER_RESULTS["cloudnet.clusterConfig"]).toBe(parseClusterConfigAnswer);
    expect(ORDER_RESULTS["cloudnet.stop"]).toBe(parseStoppingAnswer);
  });

  it("lets a relayed answer, a folder, a text and the backups be as large as they may be, every other one small", () => {
    const MIB = 1024 * 1024;
    const large: Record<string, number> = {
      "cloudnet.rest": ANSWER_MAX_BYTES,
      "cloudnet.files.list": 4 * MIB,
      "cloudnet.files.read": 8 * MIB,
      "cloudnet.backups.list": MIB,
    };
    for (const t of CLOUDNET_ORDERS) expect(answerMaxBytes(t), t).toBe(large[t] ?? 64 * 1024);
  });

  it("waits longer than the runner's own budget for the slow ones", () => {
    expect(orderTimeoutMs("cloudnet.rest", {})).toBe(75_000);
    expect(orderTimeoutMs("cloudnet.restart", {})).toBe(60_000);
    expect(orderTimeoutMs("cloudnet.openPort", {})).toBe(60_000);
    expect(orderTimeoutMs("cloudnet.closePort", {})).toBe(60_000);
    expect(orderTimeoutMs("cloudnet.hostMetrics", {})).toBe(ORDER_TIMEOUT_MS);
    expect(orderTimeoutMs("cloudnet.ports", {})).toBe(60_000);
    expect(orderTimeoutMs("cloudnet.update", {})).toBe(600_000);
    // As every order that moves a file: its transfer ends it when nothing comes any more.
    expect(orderTimeoutMs("cloudnet.restUpload", {})).toBe(TRANSFER_ORDER_TIMEOUT_MS);
    expect(orderTimeoutMs("cloudnet.restDownload", {})).toBe(TRANSFER_ORDER_TIMEOUT_MS);
    for (const t of ["cloudnet.cluster", "cloudnet.wireguard", "cloudnet.clusterConfig", "cloudnet.stop"] as const) {
      expect(orderTimeoutMs(t, {}), t).toBe(120_000);
    }
  });

  it("speaks protocol 5, keeps serving 2, and the firewall and routing stay at 4 and 3", () => {
    expect(PROTOCOL).toBe(5);
    expect(PROTOCOL_MIN).toBe(2);
    expect(FIREWALL_PROTOCOL).toBe(4);
    expect(ROUTING_PROTOCOL).toBe(3);
  });
});
