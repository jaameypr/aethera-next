import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { b64url } from "@/host/protocol/codec";
import { generateKeyPair, signBytes } from "@/host/protocol/keys";
import {
  ORDER_RESULTS,
  orderTimeoutMs,
  ordersFor,
  PROTOCOL,
  RUNNER_ROUTES,
  signAnnouncement,
  statement,
} from "@/host/protocol/messages";
import { parseHostMetrics, type PortList, type RestCall } from "@/host/protocol/cloudnet";
import type { CloudnetConfig } from "@/host/cloudnet/config";
import type { HelperAnswer, HelperRequest } from "@/host/cloudnet/helper/request";
import { HELPER_ASK_MAX_MS, HELPER_SEND_MIN_MS, HELPER_WIREGUARD_ASK_MAX_MS, type HelperCall } from "@/host/cloudnet/helper-client";
import { HELPER_RUNTIME_MAX_MS } from "@/host/cloudnet/helper/request";
import { createCloudnetHandlers } from "@/host/cloudnet/handlers";
import { HOST_METRICS_MAX_MS } from "@/host/cloudnet/metrics";
import { RELAY_CALL_MAX_MS } from "@/host/cloudnet/rest";
import { helperOptions, main, runCloudnet, SESSION_OK_FILE } from "@/host/cloudnet/main";
import { runHelper } from "@/host/cloudnet/helper/main";
import { DEFAULT_STATE_DIR } from "@/host/runner/state";
import { PassThrough } from "node:stream";
import { noDisk } from "./cloudnet-files-stand";
import { answerError } from "@/host/runner/answer-error";
import { readPoint } from "@/host/runner/address";
import { saveState, StateStore, storeKey, type RunnerState } from "@/host/runner/state";
import { RUNNER_VERSION } from "@/host/runner/version";

// The helper's peer check, as the program wires it, against a test folder
// in place of /var/lib/aethera-runner (which it is called with).
const peer = vi.hoisted(() => ({ folder: "", asked: [] as [string | undefined, string][] }));
vi.mock("@/host/cloudnet/helper/peer", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/host/cloudnet/helper/peer")>();
  return {
    ...real,
    peerProblem: vi.fn(async (instance: string | undefined, folder: string) => {
      peer.asked.push([instance, folder]);
      return real.peerProblem(instance, peer.folder);
    }),
  };
});

// The CloudNet runner: its orders (the shared node ones and CloudNet's), and
// its program (version, enroll, run, point, helper). Its port orders check
// the rules that need no book first, then ask the root helper; its REST
// order goes to the relay; nothing else reaches the machine.

const NODE = "65f0000000000000000000c7";
const panel = generateKeyPair();
const linux = process.platform === "linux";

const STATE: RunnerState = {
  nodeId: NODE,
  nodeName: "cn-1",
  panelUrl: "https://panel.test",
  panelPublicKey: panel.publicKey,
  panelId: "p",
  highestGeneration: 1,
  enrolledAt: new Date(0).toISOString(),
};

const CONFIG_FILE = {
  cloudnetDir: "/opt/cloudnet",
  restUrl: "http://127.0.0.1:2812",
  cloudnetVersion: "4.0.0-RC17",
  proxyPort: 25565,
  sshPorts: [2222],
  nodePort: 1410,
  restPort: 2812,
  wireguardPort: 51820,
  eulaAcceptedAt: "2026-12-13T10:00:00Z",
};

const FIXED = [
  { port: 2222, proto: "tcp" as const, reason: "ssh" as const },
  { port: 25565, proto: "tcp" as const, reason: "proxy" as const },
];

let dir: string;
let config: CloudnetConfig;
const envBefore = { ...process.env };

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-cloudnet-runner-"));
  // A folder that is there on any machine, for the disk figures.
  config = { ...CONFIG_FILE, cloudnetDir: dir };
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (realGetuid) Object.defineProperty(process, "getuid", realGetuid);
  else delete (process as { getuid?: unknown }).getuid;
  vi.unstubAllGlobals();
  for (const key of ["AETHERA_RUNNER_STATE", "AETHERA_CLOUDNET_CONFIG", "AETHERA_INSTALL_TOKEN"]) {
    if (envBefore[key] === undefined) delete process.env[key];
    else process.env[key] = envBefore[key];
  }
  await rm(dir, { recursive: true, force: true });
});

async function store(): Promise<StateStore> {
  await saveState(dir, STATE);
  return new StateStore(dir, STATE);
}

/** A helper that answers `answers` in turn (the last one again), and notes what it was asked. */
function fakeHelper(...answers: HelperAnswer[]) {
  const asked: HelperRequest[] = [];
  const helper = vi.fn(async (r: HelperRequest): Promise<HelperCall> => {
    asked.push(r);
    return { answer: answers[Math.min(asked.length - 1, answers.length - 1)], closed: Promise.resolve() };
  });
  return { helper, asked };
}

type Helper = (r: HelperRequest, o: { totalMs: number }) => Promise<HelperCall>;

const LIST: PortList = { opened: [{ port: 25570, proto: "tcp" }], fixed: FIXED };

async function handlers(options: { helper?: Helper; call?: (c: RestCall) => Promise<unknown>; log?: (line: string) => void; diskBusy?: () => boolean } = {}) {
  const call = vi.fn(options.call ?? (async () => ({ status: 200, contentType: "application/json", body: "{}" })));
  const bulk = { upload: vi.fn(async () => {}), download: vi.fn(async () => {}) };
  const h = createCloudnetHandlers({
    config,
    relay: { call } as never,
    bulk,
    helper: options.helper ?? fakeHelper({ ok: true, ports: LIST }).helper,
    store: await store(),
    update: async (_pin, install) => install(),
    lastUpdate: async () => null,
    disk: noDisk(),
    diskBusy: options.diskBusy ?? (() => false),
    log: options.log ?? (() => {}),
  });
  return { h, call, bulk };
}

describe("the CloudNet runner's orders", () => {
  it("are exactly the orders of its role", async () => {
    const { h } = await handlers();
    expect(Object.keys(h).sort()).toEqual([...ordersFor("cloudnet")].sort());
  });

  it("say the runner's version, its protocol and the CloudNet version the install pinned", async () => {
    const { h } = await handlers();
    const said = await h["node.version"]!({});
    expect(said).toEqual({ version: RUNNER_VERSION, protocol: PROTOCOL, cloudnetVersion: "4.0.0-RC17" });
    expect(ORDER_RESULTS["node.version"](said)).toEqual(said);
  });

  it("say the node's capacity, uptime and metrics in the shapes the panel reads", async () => {
    const { h } = await handlers();
    expect(ORDER_RESULTS["node.capacity"](await h["node.capacity"]!({}))).toMatchObject({ disk: { backup: null } });
    expect(ORDER_RESULTS["node.uptime"](await h["node.uptime"]!({}))).toMatchObject({ uptimeSeconds: expect.any(Number) });
    expect(parseHostMetrics(await h["cloudnet.hostMetrics"]!({}))).toMatchObject({ cores: expect.any(Number) });
  });

  it("refuse arguments an order does not take", async () => {
    const { h } = await handlers();
    for (const type of ["node.version", "node.capacity", "node.uptime", "cloudnet.hostMetrics", "cloudnet.ports", "cloudnet.restart"] as const) {
      await expect(h[type]!({ x: 1 }), type).rejects.toMatchObject({ code: "REFUSED" });
      await expect(h[type]!(null), type).rejects.toMatchObject({ code: "REFUSED" });
    }
    await expect(h["cloudnet.openPort"]!({ port: 25570, proto: "tcp", x: 1 })).rejects.toMatchObject({ code: "REFUSED" });
    await expect(h["cloudnet.openPort"]!({ port: "25570", proto: "tcp" })).rejects.toMatchObject({ code: "REFUSED" });
  });

  it("hand a cluster to the helper only as its parts, and refuse anything else unasked (#63)", async () => {
    const status = { publicKey: `${"B".repeat(42)}A=`, cloudnet: "active" as const, wireguard: null, config: { mode: "local" as const }, used: [] };
    const { helper, asked } = fakeHelper({ ok: true, cluster: status, state: "restarting" });
    const logs: string[] = [];
    const { h } = await handlers({ helper, log: (line) => logs.push(line) });
    const peers = [{ publicKey: `${"C".repeat(42)}A=`, host: "203.0.113.2", port: 51820, address: "10.80.3.2" }];
    const spec = { address: "10.80.3.1", range: "10.80.3.0/24", peers };
    const config = { clusterId: "0f7d2a6c-3f55-4a0e-9b62-6f0d7f6a1b2c", self: "Node-1", nodes: [{ id: "Node-2", address: "10.80.3.2" }], restart: true };
    expect(await h["cloudnet.cluster"]!({})).toEqual(status);
    expect(await h["cloudnet.wireguard"]!(spec)).toEqual(status);
    expect(await h["cloudnet.wireguard"]!({ off: true })).toEqual(status);
    const keep = [{ publicKey: peers[0].publicKey, address: peers[0].address }];
    expect(await h["cloudnet.wireguard"]!({ keep })).toEqual(status);
    expect(await h["cloudnet.clusterConfig"]!(config)).toEqual({ state: "restarting" });
    expect(await h["cloudnet.clusterConfig"]!({ local: true })).toEqual({ state: "restarting" });
    expect(asked).toEqual([
      { verb: "cluster" },
      { verb: "wireguard", ...spec },
      { verb: "wireguardOff" },
      { verb: "wireguardKeep", peers: keep },
      { verb: "clusterConfig", ...config },
      { verb: "clusterLocal" },
    ]);
    expect(logs.join("\n")).not.toContain(config.clusterId);
    for (const bad of [
      { ...spec, peers: [{ ...peers[0], address: "0.0.0.0/0" }] },
      { ...spec, postUp: "sh" },
      { off: true, range: spec.range },
      { keep: peers },
    ]) {
      await expect(h["cloudnet.wireguard"]!(bad)).rejects.toMatchObject({ code: "REFUSED" });
    }
    await expect(h["cloudnet.clusterConfig"]!({ ...config, address: "0.0.0.0" })).rejects.toMatchObject({ code: "REFUSED" });
    await expect(h["cloudnet.stop"]!({ unit: "ssh" })).rejects.toMatchObject({ code: "REFUSED" });
    expect(asked).toHaveLength(6);
  });

  it("join no cluster, which brings other game modes, while a backup is made or restored; all else of a cluster goes on", async () => {
    let busy = true;
    const status = { publicKey: `${"B".repeat(42)}A=`, cloudnet: "active" as const, wireguard: null, config: { mode: "local" as const }, used: [] };
    const { helper, asked } = fakeHelper({ ok: true, cluster: status, state: "restarting" });
    const { h } = await handlers({ helper, diskBusy: () => busy });
    const config = { clusterId: "0f7d2a6c-3f55-4a0e-9b62-6f0d7f6a1b2c", self: "Node-1", nodes: [], restart: true };
    await expect(h["cloudnet.clusterConfig"]!(config)).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    expect(asked).toEqual([]);
    // Told for its next start; taken back out of a join that failed; and a revoked node shut out: none of them waits.
    await h["cloudnet.clusterConfig"]!({ ...config, restart: false });
    await h["cloudnet.clusterConfig"]!({ local: true });
    await h["cloudnet.wireguard"]!({ keep: [] });
    expect(asked.map((r) => r.verb)).toEqual(["clusterConfig", "clusterLocal", "wireguardKeep"]);
    busy = false;
    expect(await h["cloudnet.clusterConfig"]!(config)).toEqual({ state: "restarting" });
  });

  it("never ask the helper to open a reserved port", async () => {
    const { helper } = fakeHelper({ ok: true, ports: LIST });
    const { h } = await handlers({ helper });
    for (const [port, proto] of [
      [2222, "tcp"],
      [2222, "udp"],
      [1410, "udp"],
      [2812, "tcp"],
      [51820, "udp"],
      [80, "tcp"],
      [1023, "udp"],
    ] as const) {
      const refused = h["cloudnet.openPort"]!({ port, proto });
      await expect(refused, `${port}/${proto}`).rejects.toMatchObject({ code: "RESERVED_PORT" });
      expect(answerError(await refused.catch((e: unknown) => e)).code).toBe("RESERVED_PORT");
    }
    expect(helper).not.toHaveBeenCalled();
  });

  it("never ask the helper to close SSH's port or the proxy's", async () => {
    const { helper } = fakeHelper({ ok: true, ports: LIST });
    const { h } = await handlers({ helper });
    for (const [port, proto] of [
      [2222, "tcp"],
      [2222, "udp"],
      [25565, "tcp"],
    ] as const) {
      await expect(h["cloudnet.closePort"]!({ port, proto }), `${port}/${proto}`).rejects.toMatchObject({ code: "FIXED_PORT" });
    }
    expect(helper).not.toHaveBeenCalled();
  });

  it("ask the helper to open and close the others, and answer its list", async () => {
    const { helper, asked } = fakeHelper({ ok: true, ports: LIST });
    const { h } = await handlers({ helper });
    expect(await h["cloudnet.openPort"]!({ port: 25570, proto: "tcp" })).toEqual(LIST);
    expect(await h["cloudnet.closePort"]!({ port: 25571, proto: "udp" })).toEqual(LIST);
    expect(await h["cloudnet.ports"]!({})).toEqual(LIST);
    expect(asked).toEqual([
      { verb: "openPort", port: 25570, proto: "tcp" },
      { verb: "closePort", port: 25571, proto: "udp" },
      { verb: "ports" },
    ]);
  });

  it("on the panel's own machine open and close nothing, and never ask the helper to", async () => {
    config = { ...config, proxyPort: 44950, local: { servicePorts: [44955, 45954], memoryMaxMb: 4096, proxyAddress: null } };
    const { helper } = fakeHelper({ ok: true, ports: LIST });
    const { h } = await handlers({ helper });
    for (const port of [25570, 1410, 44950]) {
      for (const order of ["cloudnet.openPort", "cloudnet.closePort"] as const) {
        const refused = await h[order]!({ port, proto: "tcp" }).catch((e: unknown) => e);
        expect(answerError(refused).code, `${order} ${port}`).toBe("FIREWALL_NOT_OURS");
      }
    }
    expect(helper).not.toHaveBeenCalled();
    const list = ORDER_RESULTS["cloudnet.ports"](await h["cloudnet.ports"]!({})) as PortList;
    expect(list.local).toMatchObject({ proxyPort: 44950, servicePorts: [44955, 45954], proxyAddress: null });
    // The helper's own refusal keeps its code too.
    const { h: other } = await handlers({ helper: fakeHelper({ ok: false, code: "FIREWALL_NOT_OURS", message: "no" }).helper });
    const err = await other["cloudnet.ports"]!({}).catch((e: unknown) => e);
    expect(answerError(err)).toEqual({ code: "FIREWALL_NOT_OURS", message: "no" });
  });

  it("name the rules around CloudNet with the machine's metrics, on the panel's own machine alone", async () => {
    config = { ...config, cloudnetDir: os.tmpdir() };
    const asked = async () => ORDER_RESULTS["cloudnet.hostMetrics"](await (await handlers({})).h["cloudnet.hostMetrics"]!({}));
    expect(await asked()).not.toHaveProperty("walls");
    config = { ...config, proxyPort: 44950, local: { servicePorts: [44955, 45954], memoryMaxMb: 4096, proxyAddress: null } };
    expect(await asked()).toMatchObject({ walls: { state: "unknown", lostAt: null } });
  });

  it("restart CloudNet through the helper", async () => {
    const { helper, asked } = fakeHelper({ ok: true, state: "restarting" });
    const { h } = await handlers({ helper });
    expect(await h["cloudnet.restart"]!({})).toEqual({ state: "restarting" });
    expect(asked).toEqual([{ verb: "restart" }]);
  });

  it("turn the helper's refusal into its code, and any code that is not the helper's into a message", async () => {
    for (const [code, expected] of [
      ["NOT_OPENED", "NOT_OPENED"],
      ["TOO_MANY_PORTS", "TOO_MANY_PORTS"],
      ["OPEN_OUTSIDE_PANEL", "OPEN_OUTSIDE_PANEL"],
      ["RESERVED_PORT", "RESERVED_PORT"],
      ["HELPER_UNREACHABLE", "HELPER_UNREACHABLE"],
      ["RANGE_TAKEN", "RANGE_TAKEN"],
      ["HOST_MESSAGE", "HOST_MESSAGE"],
      ["TIMEOUT", "HOST_MESSAGE"],
      ["CONTAINER_NOT_FOUND", "HOST_MESSAGE"],
      ["WRONG_ROLE", "HOST_MESSAGE"],
    ]) {
      const { helper } = fakeHelper({ ok: false, code, message: "ufw said no" });
      const { h } = await handlers({ helper });
      const err = await h["cloudnet.openPort"]!({ port: 25571, proto: "tcp" }).catch((e: unknown) => e);
      expect(answerError(err), code).toEqual({ code: expected, message: "ufw said no" });
    }
  });

  it("pass the helper's OPEN_OUTSIDE_PANEL on to the panel unchanged, its words included, and keep REFUSED for the rest", async () => {
    const outside = { ok: false, code: "OPEN_OUTSIDE_PANEL", message: "25570/tcp is already open outside the panel: ufw has a rule for it" } as const;
    const { h } = await handlers({ helper: fakeHelper(outside).helper });
    const err = await h["cloudnet.openPort"]!({ port: 25570, proto: "tcp" }).catch((e: unknown) => e);
    expect(answerError(err)).toEqual({ code: "OPEN_OUTSIDE_PANEL", message: outside.message });
    const refused = await (await handlers({ helper: fakeHelper({ ok: false, code: "REFUSED", message: "Not a port" }).helper })).h[
      "cloudnet.openPort"
    ]!({ port: 25570, proto: "tcp" }).catch((e: unknown) => e);
    expect(answerError(refused)).toEqual({ code: "REFUSED", message: "Not a port" });
  });

  it("refuse an answer of the helper that lacks what the order answers", async () => {
    const { h } = await handlers({ helper: fakeHelper({ ok: true }).helper });
    await expect(h["cloudnet.ports"]!({})).rejects.toThrow(/helper/i);
    await expect(h["cloudnet.restart"]!({})).rejects.toThrow(/helper/i);
  });

  it("ask the helper one request at a time", async () => {
    let now = 0;
    let most = 0;
    const helper = async (): Promise<HelperCall> => {
      most = Math.max(most, ++now);
      await new Promise((resolve) => setTimeout(resolve, 20));
      now--;
      return { answer: { ok: true, ports: LIST }, closed: Promise.resolve() };
    };
    const { h } = await handlers({ helper });
    await Promise.all([
      h["cloudnet.openPort"]!({ port: 25570, proto: "tcp" }),
      h["cloudnet.openPort"]!({ port: 25571, proto: "tcp" }),
      h["cloudnet.closePort"]!({ port: 25572, proto: "udp" }),
      h["cloudnet.ports"]!({}),
    ]);
    expect(most).toBe(1);
  });

  it("go on asking the helper after one request failed", async () => {
    let calls = 0;
    const helper = async (): Promise<HelperCall> => {
      if (++calls === 1) throw new Error("lost");
      return { answer: { ok: true, ports: LIST }, closed: Promise.resolve() };
    };
    const { h } = await handlers({ helper });
    await expect(h["cloudnet.ports"]!({})).rejects.toThrow("lost");
    expect(await h["cloudnet.ports"]!({})).toEqual(LIST);
  });

  it("hold the next request back until the helper's connection before is closed", async () => {
    let close!: () => void;
    const closed = new Promise<void>((resolve) => (close = resolve));
    const asked: HelperRequest[] = [];
    const helper: Helper = async (r) => {
      asked.push(r);
      return asked.length === 1
        ? { answer: { ok: false, code: "HELPER_UNREACHABLE", message: "The CloudNet helper did not answer within 35 s" }, closed }
        : { answer: { ok: true, ports: LIST }, closed: Promise.resolve() };
    };
    const { h } = await handlers({ helper });
    await expect(h["cloudnet.openPort"]!({ port: 25570, proto: "tcp" })).rejects.toMatchObject({ code: "HELPER_UNREACHABLE" });
    const next = h["cloudnet.ports"]!({});
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The helper may still be at work on the first: the second is not sent.
    expect(asked).toHaveLength(1);
    close();
    expect(await next).toEqual(LIST);
    expect(asked).toHaveLength(2);
  });

  it("hold it no longer than a helper runs, and answer each order within its own budget", async () => {
    const asked: { r: HelperRequest; totalMs: number }[] = [];
    const helper: Helper = async (r, o) => {
      asked.push({ r, totalMs: o.totalMs });
      return asked.length === 1
        ? { answer: { ok: false, code: "HELPER_UNREACHABLE", message: "The CloudNet helper did not answer within 35 s" }, closed: new Promise<void>(() => {}) }
        : { answer: { ok: true, ports: LIST }, closed: Promise.resolve() };
    };
    const { h } = await handlers({ helper });
    vi.useFakeTimers();
    expect(HELPER_ASK_MAX_MS).toBe(40_000);
    expect(HELPER_RUNTIME_MAX_MS).toBe(90_000);
    await expect(h["cloudnet.openPort"]!({ port: 25570, proto: "tcp" })).rejects.toMatchObject({ code: "HELPER_UNREACHABLE" });
    // Its connection never closes. The next order waits its 40 s, and is not sent.
    const second = h["cloudnet.ports"]!({}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(HELPER_ASK_MAX_MS);
    expect(await second).toMatchObject({ code: "HELPER_BUSY", message: expect.stringMatching(/still at work/) });
    expect(asked).toHaveLength(1);
    // One at 70 s goes at 90 s, when the hold ends, with what is left of its 40 s.
    await vi.advanceTimersByTimeAsync(30_000);
    const third = h["cloudnet.ports"]!({});
    await vi.advanceTimersByTimeAsync(HELPER_RUNTIME_MAX_MS - 70_000 - 1);
    expect(asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await third).toEqual(LIST);
    expect(asked).toHaveLength(2);
    expect(asked[1].totalMs).toBe(HELPER_ASK_MAX_MS - (HELPER_RUNTIME_MAX_MS - 70_000));
  });

  it("send a request only with 15 s of its 40 s left: one whose turn comes later is refused unsent, and the next goes", async () => {
    const asked: { r: HelperRequest; totalMs: number }[] = [];
    const closes: (() => void)[] = [];
    const helper: Helper = async (r, o) => {
      asked.push({ r, totalMs: o.totalMs });
      return { answer: { ok: true, ports: LIST }, closed: new Promise<void>((resolve) => closes.push(resolve)) };
    };
    const { h } = await handlers({ helper });
    vi.useFakeTimers();
    expect(HELPER_SEND_MIN_MS).toBe(15_000);
    expect(await h["cloudnet.openPort"]!({ port: 25570, proto: "tcp" })).toEqual(LIST);
    // Its turn comes with 1 ms of its 40 s left: not sent, so nothing changed.
    const late = h["cloudnet.openPort"]!({ port: 25570, proto: "udp" }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(HELPER_ASK_MAX_MS - 1);
    closes[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(await late).toMatchObject({ code: "HELPER_BUSY", message: expect.stringMatching(/still at work.*not sent/) });
    expect(asked.map((a) => a.r)).toEqual([{ verb: "openPort", port: 25570, proto: "tcp" }]);
    // The next goes at once; one whose turn comes with exactly 15 s left goes too.
    expect(await h["cloudnet.ports"]!({})).toEqual(LIST);
    expect(asked[1].totalMs).toBe(HELPER_ASK_MAX_MS);
    const inTime = h["cloudnet.ports"]!({});
    await vi.advanceTimersByTimeAsync(HELPER_ASK_MAX_MS - HELPER_SEND_MIN_MS);
    closes[1]();
    expect(await inTime).toEqual(LIST);
    expect(asked).toHaveLength(3);
    expect(asked[2].totalMs).toBe(HELPER_SEND_MIN_MS);
  });

  it("each end before the panel stops waiting: its wait is longer than the runner's worst case, with 10 s to spare", () => {
    // A relayed call: one deadline for all its requests.
    expect(orderTimeoutMs("cloudnet.rest", {})).toBeGreaterThanOrEqual(RELAY_CALL_MAX_MS + 10_000);
    // The helper's orders: their turn and the request, within HELPER_ASK_MAX_MS.
    for (const type of ["cloudnet.ports", "cloudnet.openPort", "cloudnet.closePort", "cloudnet.restart"] as const) {
      expect(orderTimeoutMs(type, {}), type).toBeGreaterThanOrEqual(HELPER_ASK_MAX_MS + 10_000);
    }
    // A cluster's: the same, within HELPER_WIREGUARD_ASK_MAX_MS.
    for (const type of ["cloudnet.cluster", "cloudnet.wireguard", "cloudnet.clusterConfig", "cloudnet.stop"] as const) {
      expect(orderTimeoutMs(type, {}), type).toBeGreaterThanOrEqual(HELPER_WIREGUARD_ASK_MAX_MS + 10_000);
    }
    // The metrics: the disk within HOST_METRICS_MAX_MS.
    expect(orderTimeoutMs("cloudnet.hostMetrics", {})).toBeGreaterThanOrEqual(HOST_METRICS_MAX_MS + 10_000);
    expect(orderTimeoutMs("node.capacity", {})).toBeGreaterThanOrEqual(HOST_METRICS_MAX_MS + 10_000);
    expect([RELAY_CALL_MAX_MS, HELPER_ASK_MAX_MS, HOST_METRICS_MAX_MS]).toEqual([60_000, 40_000, 10_000]);
  });

  it("hand a REST call to the relay as the panel sent it, checked", async () => {
    const answer = { status: 200, contentType: "application/json", body: '{"node":{}}' };
    const { h, call } = await handlers({ call: async () => answer });
    const sent = { method: "GET", path: "/api/v3/node", query: { x: "1" } };
    expect(await h["cloudnet.rest"]!(sent)).toEqual(answer);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith(sent);
  });

  it("hand bytes to the transfers for a template's endpoints only, and note a refusal in the journal", async () => {
    const lines: string[] = [];
    const { h, call, bulk } = await handlers({ log: (line) => lines.push(line) });
    const transfer = "t".repeat(22);
    const up = { path: "/api/v3/template/local/Lobby/default/file/create", query: { path: "server.properties" }, transfer, size: 3 };
    const down = { path: "/api/v3/template/local/Lobby/default/download", query: {}, transfer };
    await h["cloudnet.restUpload"]!(up);
    await h["cloudnet.restDownload"]!(down);
    expect(bulk.upload.mock.calls).toEqual([[up]]);
    expect(bulk.download.mock.calls).toEqual([[down]]);
    expect(lines).toEqual([]);

    await expect(h["cloudnet.restUpload"]!({ ...up, query: { path: "../x" } })).rejects.toMatchObject({ code: "REFUSED" });
    await expect(h["cloudnet.restUpload"]!({ ...up, path: up.path.replace("create", "append") })).rejects.toMatchObject({ code: "PATH_REFUSED" });
    await expect(h["cloudnet.restDownload"]!({ ...down, path: "/api/v3/node/config" })).rejects.toMatchObject({ code: "PATH_REFUSED" });
    expect(bulk.upload).toHaveBeenCalledTimes(1);
    expect(bulk.download).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
    expect(lines).toHaveLength(3);
    expect(lines.every((l) => l.startsWith("Refused a REST call of the panel: "))).toBe(true);
  });

  it("never hand the relay a path it does not take, nor a call that is not one", async () => {
    const { h, call } = await handlers();
    await expect(h["cloudnet.rest"]!({ method: "GET", path: "/api/v3/auth", query: {} })).rejects.toMatchObject({ code: "PATH_REFUSED" });
    await expect(h["cloudnet.rest"]!({ method: "GET", path: "/api/v3/user/x", query: {} })).rejects.toMatchObject({ code: "PATH_REFUSED" });
    for (const [method, path] of [
      ["POST", "/api/v3/database/cloudnet_rest_users/clear"],
      ["GET", "/api/v3/cluster/Node-1/command"],
      ["POST", "/api/v3/service/lobby-1/start"],
      ["DELETE", "/api/v3/node"],
    ]) {
      await expect(h["cloudnet.rest"]!({ method, path, query: {} }), `${method} ${path}`).rejects.toMatchObject({ code: "PATH_REFUSED" });
    }
    await expect(h["cloudnet.rest"]!({ method: "GET", path: "/api/v3/node", query: {}, headers: {} })).rejects.toMatchObject({ code: "REFUSED" });
    await expect(h["cloudnet.rest"]!({ method: "TRACE", path: "/api/v3/node", query: {} })).rejects.toMatchObject({ code: "REFUSED" });
    expect(call).not.toHaveBeenCalled();
  });

  it("hand the node's console one command, and refuse one of the REST module on their own", async () => {
    const lines: string[] = [];
    const { h, call } = await handlers({ log: (line) => lines.push(line) });
    const command = (text: unknown) => ({
      method: "POST",
      path: "/api/v3/cluster/Node-1/command",
      query: {},
      body: { command: text },
    });
    await h["cloudnet.rest"]!(command("tasks list"));
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith(command("tasks list"));
    call.mockClear();

    const refused = ["REST user aethera", "re\u017Ft user aethera", "\u2003rest user", "/rest user x", "tasks list\nrest user x", 5];
    for (const text of refused) {
      await expect(h["cloudnet.rest"]!(command(text)), JSON.stringify(text)).rejects.toMatchObject({ name: "HostError", code: "REFUSED" });
    }
    for (const body of [undefined, null, {}, { command: "tasks list", x: 1 }]) {
      await expect(h["cloudnet.rest"]!({ ...command(""), body }), JSON.stringify(body)).rejects.toMatchObject({ code: "REFUSED" });
    }
    expect(call).not.toHaveBeenCalled();
    // Each refusal is in the runner's journal, without the text it was sent.
    expect(lines).toHaveLength(refused.length + 4);
    for (const line of lines) {
      expect(line).toMatch(/^Refused a REST call of the panel: /);
      expect(line).not.toMatch(/aethera|\p{C}/u);
    }
  });

  it("keep an address the panel announced, as the servers runner does", async () => {
    const { h } = await handlers();
    const announcement = signAnnouncement(panel.privateKeyPem, { url: "https://panel-2.test", generation: 1, issuedAt: Date.now() });
    await h["node.announce"]!({ announcement });
    const saved = JSON.parse(await readFile(path.join(dir, "state.json"), "utf-8")) as RunnerState;
    expect(saved.otherUrls).toEqual(["https://panel-2.test"]);
    expect(saved.panelUrl).toBe("https://panel.test");
    const forged = signAnnouncement(generateKeyPair().privateKeyPem, { url: "https://evil.test", generation: 2, issuedAt: Date.now() });
    await expect(h["node.announce"]!({ announcement: forged })).rejects.toMatchObject({ code: "REFUSED" });
  });
});

/** What process.getuid answers in the program's tests: they run as root on Linux too. */
const realGetuid = Object.getOwnPropertyDescriptor(process, "getuid");
function actAs(uid: number): void {
  Object.defineProperty(process, "getuid", { value: () => uid, configurable: true, writable: true });
}
/**
 * A user that is not root: the one the tests run as, where that is not root
 * (the files they write are its own, as the config's owner check wants), or
 * else 1000, where root's files pass that check anyway.
 */
const NOT_ROOT = ((uid) => (uid !== undefined && uid !== 0 ? uid : 1000))(process.getuid?.());

describe("the CloudNet runner's program", () => {
  let printed: string[];
  let errors: string[];

  beforeEach(() => {
    // Not root, unless a test says so.
    actAs(NOT_ROOT);
    printed = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void printed.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.join(" ")));
    process.env.AETHERA_RUNNER_STATE = dir;
  });

  it("prints usage and exits 2 for a command it does not know", async () => {
    expect(await main(["frobnicate"])).toBe(2);
    expect(await main([])).toBe(2);
    // The helper takes systemd's instance name, and nothing more.
    expect(await main(["helper", "0-8614-996", "x"])).toBe(2);
    expect(errors.join("\n")).toMatch(/Usage: aethera-runner/);
  });

  it("says its version, protocol and role", async () => {
    expect(await main(["version"])).toBe(0);
    expect(printed).toEqual([JSON.stringify({ version: RUNNER_VERSION, protocol: PROTOCOL, role: "cloudnet" })]);
    expect(printed[0]).toContain('"role":"cloudnet"');
  });

  it("does not run when it is not enrolled, before it reads its CloudNet config, with the servers runner's words", async () => {
    process.env.AETHERA_CLOUDNET_CONFIG = path.join(dir, "missing.json");
    const listeners = process.listenerCount("SIGTERM");
    await expect(main(["run"])).rejects.toThrow("This runner is not enrolled. Run the install command the panel shows.");
    // No signal handler is left behind.
    expect(process.listenerCount("SIGTERM")).toBe(listeners);
  });

  it("does not run without its CloudNet config once it is enrolled", async () => {
    await saveState(dir, STATE);
    await storeKey(dir, generateKeyPair().privateKeyPem);
    const fetch = vi.fn();
    await expect(
      runCloudnet({ stateDir: dir, configPath: path.join(dir, "missing.json"), fetch: fetch as never, log: () => {} }),
    ).rejects.toThrow(/cannot be read/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not run as root", async () => {
    await saveState(dir, STATE);
    await storeKey(dir, generateKeyPair().privateKeyPem);
    const configPath = path.join(dir, "cloudnet.json");
    await writeFile(configPath, JSON.stringify(CONFIG_FILE), { mode: 0o644 });
    actAs(0);
    const fetch = vi.fn();
    await expect(runCloudnet({ stateDir: dir, configPath, fetch: fetch as never, log: () => {} })).rejects.toThrow(
      "The CloudNet runner does not run as root: run it as the user aethera-runner, as in runuser -u aethera-runner -- aethera-runner run …",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("serves a helper connection only from the runner's user, as systemd names it, before it reads a byte", async () => {
    peer.folder = dir;
    peer.asked = [];
    const owner = (await stat(dir)).uid;
    const line = '{"verb":"ports"}\n';
    const serve = async (instance: string | undefined) => {
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: Buffer[] = [];
      output.on("data", (chunk: Buffer) => chunks.push(chunk));
      const ended = new Promise<void>((resolve) => output.on("end", resolve));
      input.write(line);
      vi.spyOn(console, "error").mockImplementation(() => {});
      await runHelper(helperOptions(instance, { input, output, signal: new AbortController().signal }));
      await ended;
      return { answer: JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>, unread: input.readableLength };
    };
    // Another uid, and no name at all: refused, the request unread.
    expect(await serve(`0-8614-${owner + 1}`)).toEqual({
      answer: { ok: false, code: "REFUSED", message: "The helper takes requests from the runner's user only" },
      unread: line.length,
    });
    expect(await serve(undefined)).toEqual({
      answer: { ok: false, code: "REFUSED", message: "The helper was started without its connection's name (helper %i)" },
      unread: line.length,
    });
    // The runner's user: the request is read (what follows is the helper's, not the peer check's).
    const served = await serve(`0-8614-${owner}`);
    expect(served.unread).toBe(0);
    expect(served.answer.message ?? "").not.toMatch(/runner's user only|connection's name/);
    // Always against the runner's own state folder, with the name systemd gave.
    expect(peer.asked).toEqual([
      [`0-8614-${owner + 1}`, DEFAULT_STATE_DIR],
      [undefined, DEFAULT_STATE_DIR],
      [`0-8614-${owner}`, DEFAULT_STATE_DIR],
    ]);
  });

  it("does not enroll as root, and makes no file: the runner could not read what root wrote", async () => {
    actAs(0);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    process.env.AETHERA_INSTALL_TOKEN = "b".repeat(43);
    await expect(main(["enroll", "--panel", "https://panel.test"])).rejects.toThrow(
      "The CloudNet runner does not enroll as root: run it as the user aethera-runner, as in runuser -u aethera-runner -- aethera-runner enroll …",
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  });

  it("does not point itself as root, and makes no file", async () => {
    await saveState(dir, STATE);
    const before = (await readdir(dir)).sort();
    actAs(0);
    await expect(main(["point", "https://panel-2.test/"])).rejects.toThrow(
      "The CloudNet runner does not point as root: run it as the user aethera-runner, as in runuser -u aethera-runner -- aethera-runner point …",
    );
    expect((await readdir(dir)).sort()).toEqual(before);
  });

  it("enrolls as a CloudNet runner with the token from its environment", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      const issuedAt = Date.now();
      return new Response(
        JSON.stringify({
          nodeId: NODE,
          nodeName: "cn-1",
          panelPublicKey: panel.publicKey,
          panelId: "p",
          generation: 1,
          issuedAt,
          signature: signBytes(panel.privateKeyPem, statement("enrolled", NODE, body.publicKey as string, 1, issuedAt)),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    process.env.AETHERA_INSTALL_TOKEN = "b".repeat(43);
    expect(await main(["enroll", "--panel", "https://panel.test"])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].role).toBe("cloudnet");
    expect(sent[0].token).toBe("b".repeat(43));
    expect(printed.join("\n")).toMatch(/Enrolled as node "cn-1"/);
  });

  it("refuses to enroll without a token or a panel", async () => {
    delete process.env.AETHERA_INSTALL_TOKEN;
    await expect(main(["enroll", "--panel", "https://panel.test"])).rejects.toThrow(/AETHERA_INSTALL_TOKEN/);
    process.env.AETHERA_INSTALL_TOKEN = "b".repeat(43);
    await expect(main(["enroll"])).rejects.toThrow(/--panel/);
  });

  it("points itself to the panel's new address, as the servers runner does", async () => {
    await saveState(dir, STATE);
    expect(await main(["point", "https://panel-2.test/"])).toBe(0);
    expect(await readPoint(dir)).toEqual({ url: "https://panel-2.test" });
    expect(printed.join("\n")).toMatch(/tries https:\/\/panel-2\.test at its next connection attempt/);
    await expect(main(["point", "http://plain.test"])).rejects.toThrow(/Not an address/);
    await expect(main(["point"])).rejects.toThrow(/point <url>/);
  });

  it(`writes ${"session-ok"} with its version after a session the panel took`, async () => {
    expect(SESSION_OK_FILE).toBe("session-ok");
    await saveState(dir, STATE);
    await storeKey(dir, generateKeyPair().privateKeyPem);
    const configPath = path.join(dir, "cloudnet.json");
    await writeFile(configPath, JSON.stringify(CONFIG_FILE), { mode: 0o644 });
    const stop = new AbortController();
    const seen: string[] = [];
    const panelFetch: typeof fetch = async (input, init) => {
      const route = new URL(String(input)).pathname;
      seen.push(route);
      const body = JSON.parse(String(init?.body ?? "{}")) as { nonce?: string };
      const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
      if (route === RUNNER_ROUTES.challenge) {
        const challenge = b64url(randomBytes(48));
        return json({
          challenge,
          generation: 1,
          signature: signBytes(panel.privateKeyPem, statement("challenge", NODE, body.nonce!, challenge, 1)),
        });
      }
      if (route === RUNNER_ROUTES.session) return json({ token: "t".repeat(43), expiresInMs: 60_000, protocol: PROTOCOL });
      stop.abort();
      throw new TypeError("fetch failed");
    };
    await runCloudnet({
      stateDir: dir,
      configPath,
      fetch: panelFetch,
      signal: stop.signal,
      timing: { backoffMinMs: 10, backoffMaxMs: 20, stopWaitMs: 100 },
      log: () => {},
    });
    expect(seen.slice(0, 2)).toEqual([RUNNER_ROUTES.challenge, RUNNER_ROUTES.session]);
    expect(await readFile(path.join(dir, SESSION_OK_FILE), "utf-8")).toBe(RUNNER_VERSION);
    if (linux) expect((await stat(path.join(dir, SESSION_OK_FILE))).mode & 0o777).toBe(0o644);
  });

  it("says neutrally when it could not write session-ok after a session, and keeps running", async () => {
    await saveState(dir, STATE);
    await storeKey(dir, generateKeyPair().privateKeyPem);
    const configPath = path.join(dir, "cloudnet.json");
    await writeFile(configPath, JSON.stringify(CONFIG_FILE), { mode: 0o644 });
    // A folder where session-ok goes: it cannot be written.
    await mkdir(path.join(dir, SESSION_OK_FILE));
    const stop = new AbortController();
    const logs: string[] = [];
    const panelFetch: typeof fetch = async (input, init) => {
      const route = new URL(String(input)).pathname;
      const body = JSON.parse(String(init?.body ?? "{}")) as { nonce?: string };
      const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
      if (route === RUNNER_ROUTES.challenge) {
        const challenge = b64url(randomBytes(48));
        return json({
          challenge,
          generation: 1,
          signature: signBytes(panel.privateKeyPem, statement("challenge", NODE, body.nonce!, challenge, 1)),
        });
      }
      if (route === RUNNER_ROUTES.session) return json({ token: "t".repeat(43), expiresInMs: 60_000, protocol: PROTOCOL });
      // Long enough for the write to fail first (Windows tries a rename again for 2 s).
      await new Promise((resolve) => setTimeout(resolve, 2500));
      stop.abort();
      throw new TypeError("fetch failed");
    };
    await runCloudnet({
      stateDir: dir,
      configPath,
      fetch: panelFetch,
      signal: stop.signal,
      timing: { backoffMinMs: 10, backoffMaxMs: 20, stopWaitMs: 100 },
      log: (line) => logs.push(line),
    });
    const said = logs.filter((line) => /after-session|update is done/.test(line));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^The after-session step failed: /);
  }, 15_000);

  it("writes no session-ok when the panel took no session", async () => {
    await saveState(dir, STATE);
    await storeKey(dir, generateKeyPair().privateKeyPem);
    const configPath = path.join(dir, "cloudnet.json");
    await writeFile(configPath, JSON.stringify(CONFIG_FILE), { mode: 0o644 });
    const stop = new AbortController();
    await runCloudnet({
      stateDir: dir,
      configPath,
      fetch: async () => {
        stop.abort();
        throw new TypeError("fetch failed");
      },
      signal: stop.signal,
      timing: { backoffMinMs: 10, backoffMaxMs: 20, stopWaitMs: 100 },
      log: () => {},
    });
    await expect(stat(path.join(dir, SESSION_OK_FILE))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
