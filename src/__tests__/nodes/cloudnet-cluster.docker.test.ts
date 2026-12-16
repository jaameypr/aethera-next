import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { CLOUDNET_CURRENT } from "@/host/protocol/cloudnet-releases";
import { MANIFEST_NAME, SIGNATURE_NAME, cloudnetAsset, manifestText } from "@/host/protocol/release";
import type { ClusterView } from "@/lib/networks/cluster-types";
import {
  CA_FILE,
  DEBIAN_IMAGE,
  NODE1,
  PANEL_PORT,
  UBUNTU_IMAGE,
  cloudnetRunnerBinary,
  exec,
  execAsync,
  machine,
  removeMachine,
  up,
  version,
  type Harness,
  type Run,
} from "./harness/harness";
import { OLD_CLOUDNET, withOldCloudnet } from "./harness/old-cloudnet";
import { TestPanel, installScriptWith, runnerRoutes, serveFiles } from "./harness/test-panel";
import { nodeMaker } from "./maker";

// Nodes of one network as one CloudNet cluster over a real WireGuard, a node
// of another network beside them, and everything that is asked of that (#63):
// CloudNet updated on both, services on both and each reachable from the
// other, nothing more reachable from outside than with one node, nothing of
// one network from the other, a cluster that is healed after its line was
// cut, a third node that comes in and one that leaves from between the
// others, and a network that is shut to a node the moment it is revoked.
//
// One service is a real Paper server, as a server listens only at its node's
// address and a proxy at all of them. The others are Velocity processes, also
// where a server would stand: they need a tenth of the memory. No player
// joins: that a proxy reaches a server is a connection from its machine.
//
// Opt in: three systemd machines at a time with the real CloudNet, Java and ufw, and a
// kernel with WireGuard. Likely two hours, and 6 GB of memory.
//
//   NODES_TEST_CLOUDNET=1 npx vitest run src/__tests__/nodes/cloudnet-cluster.docker.test.ts

// As next.config.ts puts it into a build: no CloudNet is updated while the panel does not know its own version.
await vi.hoisted(async () => {
  process.env.NEXT_PUBLIC_APP_VERSION = (await import("./harness/harness")).version();
});

const ENABLED = process.env.NODES_TEST_CLOUDNET === "1";
const A = { name: "nodes-test-cl-a", image: DEBIAN_IMAGE, ip: "172.31.250.41" };
const B = { name: "nodes-test-cl-b", image: UBUNTU_IMAGE, ip: "172.31.250.42" };
const X = { name: "nodes-test-cl-x", image: DEBIAN_IMAGE, ip: "172.31.250.43" };
/** In the network with A and B, once X is not needed any more. */
const C = { name: "nodes-test-cl-c", image: DEBIAN_IMAGE, ip: "172.31.250.44" };
const RELEASE_PATH = "/test/cloudnet/";
const MINUTE = 60_000;
/** The first port of CloudNet's servers, and the one the task of this test starts at. */
const SERVICE_PORT = 44955;
/** The Paper server's, and a version that runs on the install's Java. */
const PAPER_PORT = 45955;
const PAPER = "1.21.8";

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let release: string;
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
let cloudnet: typeof import("@/lib/nodes/cloudnet.service");
let client: typeof import("@/lib/networks/cloudnet-client");
let connect: typeof import("@/lib/networks/cluster-connect");
let remove: typeof import("@/lib/networks/cluster-remove");
let seen: typeof import("@/lib/networks/cluster-cloudnet");
let jobs: typeof import("@/lib/networks/cluster-job");
let view: typeof import("@/lib/networks/cluster-view");
let states: typeof import("@/lib/networks/network-state");
let updates: typeof import("@/lib/networks/cloudnet-update");
/** What the install script puts on a machine: the CloudNet before the panel's, until the first two have it. */
let installsOld = true;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
const admin = new mongoose.Types.ObjectId().toString();

/** The network with A and B, and the other one with X. */
let net: { id: string; key: string };
let other: { id: string; key: string };
const ids: Record<string, string> = {};

function ok(run: Run, what: string): string {
  if (run.status !== 0) throw new Error(`${what} failed (${run.status}): ${run.out}`);
  return run.out;
}

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** nmap's state of each port asked about, from node1, a machine of no network. */
async function scan(kind: "-sT" | "-sU", ip: string, ports: string, extra = ""): Promise<Map<number, string>> {
  const out = ok(await execAsync(NODE1.name, `nmap -Pn -n -T4 --max-retries 1 ${extra} ${kind} -p${ports} ${ip} -oG -`, { timeoutMs: 900_000 }), "nmap");
  const states = new Map<number, string>();
  for (const [, port, state] of out.matchAll(/(\d+)\/([a-z|]+)\/(?:tcp|udp)\//g)) states.set(Number(port), state);
  const ignored = /Ignored State: ([a-z|]+) \(\d+\)/.exec(out)?.[1] ?? "";
  if (ports !== "-") for (const port of ports.split(",").map(Number)) if (!states.has(port)) states.set(port, ignored);
  return states;
}

/** Whether a TCP connection from a machine to an address gets through within three seconds. */
async function gets(from: string, ip: string, port: number): Promise<boolean> {
  return (await execAsync(from, `timeout 3 bash -c 'exec 3<>/dev/tcp/${ip}/${port}'`, { timeoutMs: 30_000 })).status === 0;
}

/** Every two nodes of the network's cluster, by the last letter of their names, as the network's page draws them. */
async function lines(): Promise<Record<string, string>> {
  const { nodes: all, links } = await states.getNetworkState(net.id);
  const letter = (id: string) => all.find((n) => n.id === id)!.name.slice(-1);
  return Object.fromEntries(links.map((one) => [one.nodes.map(letter).sort().join(""), one.state]));
}

const startedAt = (name: string) => ok(exec(name, "systemctl show -p ActiveEnterTimestampMonotonic --value cloudnet"), "systemctl show").trim();
const address = async (name: string) => (await NodeModel.findById(ids[name]).lean())?.cluster?.address ?? "";
const shown = async (): Promise<ClusterView> => {
  globalThis.aetheraClustersSeen?.clear();
  return view.clusterView(net.id, { manage: true });
};
/** A console line on a node, with what CloudNet answered in the test's output. */
async function typed(name: string, command: string): Promise<void> {
  console.log(`--- ${name} > ${command}\n${(await client.cloudnetCommand(ids[name], command)).join("\n")}`);
}
/** How often a machine's kernel sends again what gets no answer. */
const triesOf = (m: { name: string }) => ok(exec(m.name, "cat /proc/sys/net/ipv4/tcp_retries2"), "cat").trim();
/** Sets when the machines' kernels give up a connection that gets no answer. */
const giveUpAfter = (tries: number, machines: { name: string }[]) =>
  machines.forEach((m) => ok(exec(m.name, `sysctl -w net.ipv4.tcp_retries2=${tries}`), "sysctl"));
/** Waits for the network's change to end, and says what it came to. */
async function ended(id = net.id) {
  await jobs.jobDone(id);
  const job = (await NetworkModel.findById(id).lean())!.cluster!.job!;
  console.log(`--- ${job.kind} ${job.nodeName}: ${job.state} at ${job.step} ${job.error ?? ""} ${job.errorNodes.join(", ")}`);
  return job;
}

describe.skipIf(!ENABLED)("the nodes of one network, and one of another", () => {
  beforeAll(async () => {
    harness = up();
    ok(exec(NODE1.name, "apk add --no-cache nmap >/dev/null", { timeoutMs: 300_000 }), "apk add nmap");
    const keys = generateKeyPairSync("ed25519");
    const releaseKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
    release = mkdtempSync(path.join(os.tmpdir(), "aethera-cl-release-"));
    const dir = path.join(release, "v");
    mkdirSync(dir);
    const at = path.join(dir, cloudnetAsset("amd64"));
    copyFileSync(cloudnetRunnerBinary(version(), { releaseKeyPem }), at);
    const sha256 = { amd64: createHash("sha256").update(readFileSync(at)).digest("hex"), arm64: "0".repeat(64) };
    const manifest = manifestText(version(), sha256);
    writeFileSync(path.join(dir, MANIFEST_NAME), manifest);
    writeFileSync(path.join(dir, SIGNATURE_NAME), sign(null, Buffer.from(manifest), keys.privateKey));

    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.APP_PUBLIC_URL = harness.panelUrl;
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    process.env.AETHERA_CLOUDNET_RUNNER = `${version()} ${sha256.amd64} ${sha256.arm64}`;
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    cloudnet = await import("@/lib/nodes/cloudnet.service");
    client = await import("@/lib/networks/cloudnet-client");
    connect = await import("@/lib/networks/cluster-connect");
    remove = await import("@/lib/networks/cluster-remove");
    seen = await import("@/lib/networks/cluster-cloudnet");
    await (await import("@/lib/networks/cluster-shut-out")).followShutOuts();
    jobs = await import("@/lib/networks/cluster-job");
    view = await import("@/lib/networks/cluster-view");
    states = await import("@/lib/networks/network-state");
    updates = await import("@/lib/networks/cloudnet-update");
    ({ NodeModel } = await import("@/lib/db/models/node"));
    ({ NetworkModel } = await import("@/lib/db/models/network"));
    panel = new TestPanel({
      host: harness.listenHost,
      port: PANEL_PORT,
      cert: harness.cert,
      key: harness.key,
      routes: [
        ...installScriptWith({ version: version(), sha256, base: `${harness.panelUrl}${RELEASE_PATH.replace(/\/$/, "")}`, releaseKeyPem }).map((route) => ({
          ...route,
          handler: async (...asked: Parameters<typeof route.handler>) => {
            const answer = await route.handler(...asked);
            return installsOld ? new Response(withOldCloudnet(await answer.text()), answer) : answer;
          },
        })),
        ...serveFiles(RELEASE_PATH, dir),
        ...(await runnerRoutes()),
      ],
    });
    await panel.start();
    await updates.watchCloudnetUpdates();
    const { createNetwork } = await import("@/lib/networks/network.service");
    await nodeMaker(admin);
    net = await createNetwork("Cluster", "cluster", admin);
    other = await createNetwork("Other", "other", admin);
  }, 30 * MINUTE);

  afterAll(async () => {
    await panel?.stop();
    (await import("@/lib/nodes/presence")).forgetAll();
    await mongoose.disconnect();
    await mongo?.stop();
    if (release) rmSync(release, { recursive: true, force: true });
    for (const m of [A, B, X, C]) removeMachine(m.name);
  }, 5 * MINUTE);

  beforeEach(({ onTestFailed }) => {
    onTestFailed(() => {
      for (const m of [A, B, C]) {
        const said = exec(
          m.name,
          "journalctl -a --no-pager -o short-precise -u aethera-cloudnet-update -u aethera-runner -u aethera-wireguard -u cloudnet -u 'aethera-cloudnet-helper@*' -n 50 2>&1; ip -4 addr; ip route; wg show aethera0 | grep -v 'private key'; ufw status verbose",
        );
        console.log(`--- ${m.name}\n${said.out}`);
      }
    });
  });

  /** The node as it is added, before its machine is there: its install command. */
  async function add(m: typeof A, networkId: string): Promise<string> {
    const added = await nodes.addNode(m.name.slice(-4), await nodeMaker(admin), { role: "cloudnet", network: { id: networkId } });
    ids[m.name] = added.nodeId;
    return `${setup.cloudnetInstallCommand(harness.panelUrl, added.token, 25565)} --ca-cert ${CA_FILE} --accept-eula`;
  }

  /** A fresh machine, installed with the panel's command into the network. */
  async function install(m: typeof A, networkId: string, command?: string): Promise<void> {
    machine(m.name, m.image, m.ip, { systemd: true, packages: ["openssh-server", "iproute2", "procps"] });
    ok(exec(m.name, "for unit in ssh.socket ssh.service; do if systemctl is-enabled --quiet $unit; then systemctl start $unit; fi; done"), "start SSH");
    ok(await execAsync(m.name, command ?? (await add(m, networkId)), { timeoutMs: 20 * MINUTE }), `install ${m.name}`);
    await until(`${m.name} online`, async () => (await nodes.listNodes()).find((n) => n.id === ids[m.name])?.online === true, 2 * MINUTE);
    // The harness's network hides the machines' addresses from the panel: set, as an admin behind a NAT would.
    await view.setNodeEndpoint(networkId, ids[m.name], admin, { host: m.ip });
  }

  it("1: three machines install, two into one network", async () => {
    // Both added before either says what it runs: the panel adds none beside an older CloudNet.
    const commands = [await add(A, net.id), await add(B, net.id)];
    await install(A, net.id, commands[0]);
    await install(B, net.id, commands[1]);
    installsOld = false;
    await install(X, other.id);
    expect((await shown()).nodes.map((n) => n.link)).toEqual(["alone", "alone"]);
    // Alone, as before: no interface, no rule, nothing but 127.0.0.1.
    for (const m of [A, B, X]) {
      expect(exec(m.name, "ip link show aethera0").status).not.toBe(0);
      expect(ok(exec(m.name, "ufw status"), "ufw")).not.toMatch(/aethera-(wireguard|cluster)/);
      expect(ok(exec(m.name, "ss -Hltn | grep ':1410 '"), "ss")).toMatch(/127\.0\.0\.1\]?:1410/);
    }
  }, 60 * MINUTE);

  it("2: the second one is connected, and nothing is open to the outside meanwhile", async () => {
    // As a provider's script may do it: all of 10.0.0.0/8, in a table that /proc does not show.
    ok(exec(B.name, "ip route add 10.0.0.0/8 via $(ip -4 route show default | awk '{ print $3; exit }') table 100"), "ip route");
    const before = startedAt(A.name);
    await typed(A.name, "tasks create Keep VELOCITY");
    for (const line of ["maxHeapMemory 96", "staticServices true"]) await typed(A.name, `tasks task Keep set ${line}`);
    let open: number[] = [];
    let watching = true;
    const watch = (async () => {
      while (watching) {
        const found = await scan("-sT", A.ip, "1410,2812,44955");
        open = [...open, ...[...found].filter(([, state]) => state === "open").map(([port]) => port)];
      }
    })();
    await connect.connectNode(net.id, ids[B.name], admin);
    const job = await ended();
    watching = false;
    await watch;
    expect(job).toMatchObject({ state: "done", error: null });
    expect((await NetworkModel.findById(net.id).lean())!.cluster!.range).toMatch(/^(172\.|192\.168\.)/);
    expect(await lines()).toEqual({ ab: "connected" });
    expect(open).toEqual([]);
    expect(startedAt(A.name)).not.toBe(before);
    expect((await shown()).nodes.map((n) => n.link)).toEqual(["connected", "connected"]);
    // A static task stays where its files are, and both CloudNets know it.
    expect((await shown()).loose).toEqual([]);
    for (const m of [A, B]) {
      const task = JSON.parse(ok(exec(m.name, "cat /opt/cloudnet/local/tasks/Keep.json"), "cat")) as { associatedNodes: string[] };
      expect(task.associatedNodes).toEqual([await client.cloudnetIdentity(ids[A.name])]);
    }

    for (const m of [A, B]) {
      const own = await address(m.name);
      const listening = ok(exec(m.name, "ss -Hltn"), "ss").split("\n");
      const at = (port: number) => listening.filter((line) => new RegExp(`:${port}\\s`).test(line)).join("\n");
      expect(at(1410)).toContain(`${own}]:1410`);
      expect(at(1410)).not.toMatch(/0\.0\.0\.0|\*:1410\s+\S+$|\[::\]:1410/);
      expect(at(2812)).toMatch(/127\.0\.0\.1/);
      // Only root reads the key, and only the helper's folder has it.
      expect(ok(exec(m.name, "find / -xdev -name 'private.key' -path '*aethera*' -printf '%m %u\\n'"), "find")).toMatch(/^600 root$/m);
    }
    // The helper's unit may set it, and did.
    expect([A, B].map(triesOf)).toEqual(["8", "8"]);
  }, 30 * MINUTE);

  it("3: CloudNet is updated on both, one after the other, and they are one cluster again", async () => {
    const versions = async () => (await nodes.listNodes()).filter((n) => [ids[A.name], ids[B.name]].includes(n.id)).map((n) => n.cloudnetVersion);
    await until("both versions", async () => (await versions()).every((one) => one === OLD_CLOUDNET), 3 * MINUTE);
    const places = [await address(A.name), await address(B.name)];
    const { resolveNetworkAccess } = await import("@/lib/networks/network-access");
    await updates.startNetworkCloudnetUpdate((await resolveNetworkAccess(net.key, admin))!, admin, CLOUDNET_CURRENT.version);
    const started = Date.now();
    const update = async () => (await updates.networkCloudnetView(net.id, true)).update;
    await until("the update's end", async () => (await update())?.state !== "running", 25 * MINUTE);
    const end = await update();
    console.log(`--- update: ${JSON.stringify(end)} after ${(Date.now() - started) / 1000} s`);
    expect(end).toMatchObject({ state: "done", nodes: [{ state: "done" }, { state: "done" }] });
    await until("both new versions", async () => (await versions()).every((one) => one === CLOUDNET_CURRENT.version), 3 * MINUTE);

    // What the live check of the Nodes tab says, and each CloudNet for itself.
    await until("the cluster is whole", async () => (await shown()).nodes.every((n) => n.link === "connected"), 3 * MINUTE);
    expect(await shown()).toMatchObject({ split: null, leftover: [], orphans: [] });
    for (const m of [A, B]) {
      const live = await seen.clusterLiveAt(ids[m.name]);
      expect(live.map((one) => one.ready), m.name).toEqual([true, true]);
      expect(live.filter((one) => one.head)).toHaveLength(1);
    }
    for (const [i, m] of [A, B].entries()) {
      expect(await address(m.name)).toBe(places[i]);
      expect(ok(exec(m.name, "ss -Hltn | grep ':1410 '"), "ss")).toContain(places[i]);
    }
    states.forgetNetworkStates();
    expect(await lines()).toEqual({ ab: "connected" });
  }, 40 * MINUTE);

  it("4: services run on both, and each node reaches the other's", async () => {
    await typed(A.name, "tasks create Echo VELOCITY");
    for (const line of ["maxHeapMemory 128", `startPort ${SERVICE_PORT}`]) await typed(A.name, `tasks task Echo set ${line}`);
    await typed(A.name, "version installtemplate local:Echo/default velocity latest");
    // Its console answers before the download is through.
    await until("the template", () => exec(A.name, "ls /opt/cloudnet/local/templates/Echo/default/*.jar").status === 0, 10 * MINUTE);
    // What the Nodes tab says of templates: they are not copied by themselves.
    expect(exec(B.name, "test -e /opt/cloudnet/local/templates/Echo/default/velocity.jar").status).not.toBe(0);
    await typed(A.name, "cluster push templates local:Echo/default");
    await until("the template on the second node", () => exec(B.name, "ls /opt/cloudnet/local/templates/Echo/default/*.jar").status === 0, 2 * MINUTE);
    const names = await Promise.all([A, B].map((m) => client.cloudnetIdentity(ids[m.name])));
    for (const name of names) await typed(A.name, `create by Echo 1 --start --node ${name}`);
    const running = async () => {
      states.forgetNetworkStates();
      const { services } = await states.getNetworkState(net.id);
      return services.filter((s) => s.task === "Echo" && s.phase !== "stopped" && s.phase !== "starting");
    };
    await until("a service on each node", async () => new Set((await running()).map((s) => s.nodeId)).size === 2, 5 * MINUTE);

    const [a, b] = [await address(A.name), await address(B.name)];
    expect(await gets(A.name, b, SERVICE_PORT)).toBe(true);
    expect(await gets(B.name, a, SERVICE_PORT)).toBe(true);

    // A server on the second node, from a template only that one has: at its private address and nowhere else.
    await typed(B.name, "tasks create Lobby MINECRAFT_SERVER");
    for (const line of ["maxHeapMemory 512", `startPort ${PAPER_PORT}`]) await typed(B.name, `tasks task Lobby set ${line}`);
    await typed(B.name, `version installtemplate local:Lobby/default paper ${PAPER}`);
    await until("the server's template", () => exec(B.name, "ls /opt/cloudnet/local/templates/Lobby/default/*.jar").status === 0, 10 * MINUTE);
    expect(exec(A.name, "test -e /opt/cloudnet/local/templates/Lobby/default/paper.jar").status).not.toBe(0);
    await typed(B.name, `create by Lobby 1 --start --node ${names[1]}`);
    await until("the server on the second node", () => gets(A.name, b, PAPER_PORT), 10 * MINUTE);
    const at = ok(exec(B.name, `ss -Hltn | grep ':${PAPER_PORT} '`), "ss");
    expect(at).toMatch(new RegExp(`${b.replaceAll(".", "\\.")}\\]?:${PAPER_PORT} `));
    expect(at.trim().split("\n")).toHaveLength(1);
    expect((await shown()).reach).toEqual([]);
    // Over the tunnel there is CloudNet and its services, and else only what is open to everyone (SSH, the proxy).
    for (const port of [2812, 51820]) {
      expect(await gets(A.name, b, port), `${port}`).toBe(false);
      expect(await gets(B.name, a, port), `${port}`).toBe(false);
    }
  }, 60 * MINUTE);

  it("5: from outside there is still only SSH and the proxy, and the other network reaches nothing", async () => {
    for (const m of [A, B]) {
      const tcp = await scan("-sT", m.ip, "-", "--min-rate 2000");
      const answering = [...tcp].filter(([, state]) => state !== "filtered").map(([port]) => port);
      expect(answering.filter((port) => port !== 22 && port !== 25565), m.name).toEqual([]);
      // WireGuard's port is open for the peer's address alone; whoever else asks hears nothing.
      const udp = await scan("-sU", m.ip, "1410,2812,51820");
      for (const [port, state] of udp) expect(state, `${m.name} ${port}`).toBe("open|filtered");
    }
    const range = (await NetworkModel.findById(net.id).lean())!.cluster!.range!;
    for (const m of [A, B]) {
      const own = await address(m.name);
      for (const port of [1410, 2812, SERVICE_PORT, PAPER_PORT]) {
        expect(await gets(X.name, own, port), `X to ${own}:${port}`).toBe(false);
        // Also when it sends what is for the range to the machine itself, as a neighbour on one wire can.
        ok(exec(X.name, `ip route replace ${range} via ${m.ip}`), "ip route");
        expect(await gets(X.name, own, port), `X by way of ${m.name} to ${own}:${port}`).toBe(false);
        ok(exec(X.name, `ip route del ${range}`), "ip route");
      }
    }
    const peers = ok(exec(A.name, "wg show aethera0 allowed-ips"), "wg show");
    expect(peers.trim().split("\n")).toHaveLength(1);
    expect(peers).toMatch(new RegExp(`\\s${(await address(B.name)).replaceAll(".", "\\.")}/32$`, "m"));
  }, 60 * MINUTE);

  it("6: after a restart of both machines the cluster is whole again", async () => {
    // The other network was needed for the one before.
    removeMachine(X.name);
    for (const m of [B, A]) {
      ok(exec(m.name, "systemctl stop cloudnet aethera-wireguard && ip link del aethera0 2>/dev/null; true", { timeoutMs: 3 * MINUTE }), "stop");
      expect(exec(m.name, "ip link show aethera0").status).not.toBe(0);
    }
    // The kernel's own again, and one that the machine's owner set lower.
    giveUpAfter(15, [A]);
    giveUpAfter(5, [B]);
    // As a boot does: CloudNet alone is wanted, and its unit brings WireGuard up before it.
    for (const m of [A, B]) ok(exec(m.name, "systemctl start cloudnet", { timeoutMs: 3 * MINUTE }), "start");
    await until("whole again", async () => (await shown()).nodes.every((n) => n.link === "connected"), 5 * MINUTE);
    expect([A, B].map(triesOf)).toEqual(["8", "5"]);
    giveUpAfter(8, [B]);
    for (const m of [A, B]) expect(ok(exec(m.name, "ss -Hltn | grep ':1410 '"), "ss")).toContain(await address(m.name));
  }, 20 * MINUTE);

  it("7: after the line between them was cut they stay apart, the tab says so, and connecting heals it", async ({ onTestFinished }) => {
    expect(await shown()).toMatchObject({ split: null, leftover: [] });
    // Nothing is refused, so neither side hears of it: as a line that fails.
    const cut = (how: "-I" | "-D") => exec(B.name, `iptables ${how} INPUT -i aethera0 -j DROP && iptables ${how} OUTPUT -o aethera0 -j DROP`);
    // Whatever comes of it: the rows after this one need the line.
    onTestFinished(() => void cut("-D"));
    const ready = async () =>
      Promise.all([A, B].map(async (m) => (await seen.clusterSeenBy(ids[m.name])).filter((one) => one.ready && !one.self).length));
    // What the overview says of the one that the other does not hear from.
    const heard = async () => (await states.getNetworkState(net.id)).nodes.every((n) => n.cloudnetAlive === true);
    await until("the state hears from both", heard, MINUTE);
    ok(cut("-I"), "iptables");
    const since = Date.now();
    await until("the tab says apart", async () => (await shown()).nodes.every((n) => n.link === "apart"), MINUTE);
    await until("the state says so of one", async () => !(await heard()), MINUTE);
    console.log(`--- apart after ${(Date.now() - since) / 1000} s, while CloudNet's own READY of the other is ${await ready()}`);
    // Until each CloudNet has noticed: before that they go on as if nothing had been. That is when the kernel gives the
    // connection up, after some two minutes; here it does so within one.
    expect([A, B].map(triesOf)).toEqual(["8", "8"]);
    giveUpAfter(6, [A, B]);
    await until("both CloudNets notice", async () => (await ready()).every((count) => count === 0), 5 * MINUTE);
    console.log(`--- both noticed after ${(Date.now() - since) / 1000} s`);
    giveUpAfter(8, [A, B]);
    ok(cut("-D"), "iptables");
    await until("the line is back", async () => gets(A.name, await address(B.name), 1410), MINUTE);
    await new Promise((r) => setTimeout(r, MINUTE));
    const apart = await shown();
    expect(apart.nodes.map((n) => n.link)).toEqual(["apart", "apart"]);
    expect(apart.split).not.toBeNull();
    expect([apart.split!.keep.length, apart.split!.restart.length]).toEqual([1, 1]);
    const machineOf = (name: string) => [A, B].find((m) => m.name.endsWith(name))!;
    const [stays, restarts] = [machineOf(apart.split!.keep[0]), machineOf(apart.split!.restart[0])];
    expect(apart.nodes.filter((n) => n.canConnect).map((n) => n.id)).toEqual([ids[restarts.name]]);

    const before = [startedAt(stays.name), startedAt(restarts.name)];
    await connect.connectNode(net.id, ids[restarts.name], admin);
    expect(await ended()).toMatchObject({ kind: "connect", state: "done", error: null });
    expect(startedAt(stays.name)).toBe(before[0]);
    expect(startedAt(restarts.name)).not.toBe(before[1]);
    expect(await shown()).toMatchObject({ split: null });
    expect((await shown()).nodes.map((n) => n.link)).toEqual(["connected", "connected"]);
    await until("the state hears from both again", heard, MINUTE);
    // One head, and both name it.
    const heads = await Promise.all([A, B].map(async (m) => (await seen.clusterSeenBy(ids[m.name])).filter((one) => one.head).map((one) => one.cloudnetId)));
    expect(heads).toEqual(Array(2).fill([await client.cloudnetIdentity(ids[stays.name])]));
  }, 30 * MINUTE);

  it("8: a third node comes in while the two run on, and the state is told by the larger side when the first is cut off", async ({ onTestFinished }) => {
    const before = [A, B].map((m) => startedAt(m.name));
    await install(C, net.id);
    expect(await lines()).toEqual({ ab: "connected" });
    await connect.connectNode(net.id, ids[C.name], admin);
    expect(await ended()).toMatchObject({ kind: "connect", state: "done", error: null });
    expect([A, B].map((m) => startedAt(m.name))).toEqual(before);
    expect((await shown()).nodes.map((n) => n.link)).toEqual(["connected", "connected", "connected"]);
    const whole = { ab: "connected", ac: "connected", bc: "connected" };
    await until("every two are connected", async () => JSON.stringify(Object.entries(await lines()).sort()) === JSON.stringify(Object.entries(whole)), MINUTE);
    for (const [from, to] of [[A, C], [C, A], [B, C], [C, B]]) expect(await gets(from.name, await address(to.name), 1410), `${from.name} to ${to.name}`).toBe(true);

    // Cut off, and back before any kernel gives the connection up: all is as before, though nobody heard anything of
    // anyone for longer than the 30 s that CloudNet itself would wait.
    giveUpAfter(15, [A, B, C]);
    onTestFinished(() => giveUpAfter(8, [A, B, C]));
    const cut = (how: "-I" | "-D") =>
      ok(exec(A.name, `iptables ${how} INPUT -i aethera0 -j DROP && iptables ${how} OUTPUT -o aethera0 -j DROP`), "iptables");
    cut("-I");
    try {
      const asked = globalThis.aetheraNetworkStates?.get(net.id)?.known.answered;
      await until("the state says who is cut off", async () => {
        const { nodes: all } = await states.getNetworkState(net.id);
        return JSON.stringify(all.map((n) => [n.id, n.cloudnetAlive])) === JSON.stringify([[ids[A.name], false], [ids[B.name], true], [ids[C.name], true]]);
      }, MINUTE);
      console.log(`--- asked before: ${[A, B, C].find((m) => ids[m.name] === asked)?.name}`);
      expect(await lines()).toEqual({ ab: "apart", ac: "apart", bc: "connected" });
      // Soon the two wait for the one that is cut off, and say nothing new to each other either: they still have each other.
      const standing = async () => (await Promise.all([B, C].map((m) => seen.clusterLiveAt(ids[m.name])))).every((all) => all.every((one) => one.self || !one.ready));
      await until("the two stand still", standing, 2 * MINUTE);
      const since = Date.now();
      // The first look of the tab takes longer than it waits for, so it is asked again, as a page does.
      let tab = await shown();
      await until("the tab has looked", async () => (tab = await view.clusterView(net.id, { manage: true })).nodes.every((n) => n.link !== "unknown"), MINUTE);
      expect(tab.nodes.map((n) => [n.link, n.canConnect])).toEqual([["apart", true], ["connected", false], ["connected", false]]);
      expect(tab.split).toEqual({ keep: [B, C].map((m) => m.name.slice(-4)), restart: [A.name.slice(-4)] });
      states.forgetNetworkStates();
      await until("the state says so too", async () => JSON.stringify(await lines()) === JSON.stringify({ ab: "apart", ac: "apart", bc: "connected" }), MINUTE);
      await new Promise((r) => setTimeout(r, Math.max(0, 45_000 - (Date.now() - since))));
    } finally {
      cut("-D");
    }
    const isWhole = async () => JSON.stringify(Object.entries(await lines()).sort()) === JSON.stringify(Object.entries(whole));
    await until("whole again", isWhole, 3 * MINUTE);
    // And stays so once each has gone on: that is when one would throw out another that still waits.
    await new Promise((r) => setTimeout(r, MINUTE));
    const ready = async (m: { name: string }) =>
      (await seen.clusterSeenBy(ids[m.name])).filter((one) => one.ready && !one.self).map((one) => one.cloudnetId).sort();
    const named = async (...those: { name: string }[]) => (await Promise.all(those.map((m) => client.cloudnetIdentity(ids[m.name])))).sort();
    expect(await Promise.all([A, B, C].map(ready))).toEqual([await named(B, C), await named(A, C), await named(A, B)]);
    expect([A, B].map((m) => startedAt(m.name))).toEqual(before);
  }, 60 * MINUTE);

  it("9: when a machine is lost for good the others go on within minutes, still connected, and it can come back", async () => {
    const cut = (how: "-I" | "-D") =>
      ok(exec(A.name, `iptables ${how} INPUT -i aethera0 -j DROP && iptables ${how} OUTPUT -o aethera0 -j DROP`), "iptables");
    const before = [B, C].map((m) => startedAt(m.name));
    const at = async (m: { name: string }) => Object.fromEntries((await seen.clusterLiveAt(ids[m.name])).map((one) => [one.cloudnetId, one.ready]));
    const [a, b, c] = await Promise.all([A, B, C].map((m) => client.cloudnetIdentity(ids[m.name])));
    cut("-I");
    const since = Date.now();
    try {
      await until("the two go on without it", async () => JSON.stringify([await at(B), await at(C)].map((one) => [one[a], one[b], one[c]])) === JSON.stringify(Array(2).fill([false, true, true])) && Date.now() - since > MINUTE, 6 * MINUTE);
      console.log(`--- the two go on ${(Date.now() - since) / 1000} s after the third was lost`);
      await new Promise((r) => setTimeout(r, MINUTE));
      for (const m of [B, C]) expect(await at(m), m.name).toEqual({ [a]: false, [b]: true, [c]: true });
    } finally {
      cut("-D");
    }
    await until("the line is back", async () => gets(A.name, await address(B.name), 1410), MINUTE);
    expect((await shown()).nodes.map((n) => [n.link, n.canConnect])).toEqual([["apart", true], ["connected", false], ["connected", false]]);
    await connect.connectNode(net.id, ids[A.name], admin);
    expect(await ended()).toMatchObject({ kind: "connect", state: "done", error: null });
    expect((await shown()).nodes.map((n) => n.link)).toEqual(["connected", "connected", "connected"]);
    expect([B, C].map((m) => startedAt(m.name))).toEqual(before);
  }, 60 * MINUTE);

  it("10: the one in the middle drains and leaves, and the others are a whole network that works", async () => {
    const own = await address(A.name);
    const before = [A, C].map((m) => startedAt(m.name));
    const name = await client.cloudnetIdentity(ids[B.name]);
    await typed(A.name, "tasks create Solo VELOCITY");
    await typed(A.name, `tasks task Solo add node ${name}`);
    expect((await shown()).orphans).toEqual([]);
    await typed(A.name, `create by Echo 1 --start --node ${name}`);
    await until("a service on it", async () => {
      states.forgetNetworkStates();
      return (await remove.removalOf(net.id, ids[B.name])).services.some((s) => !s.stopped);
    }, 3 * MINUTE);
    await remove.removeFromNetwork(net.id, ids[B.name], admin, { wait: true });
    await until("draining", async () => (await shown()).nodes.some((n) => n.link === "draining"), MINUTE);
    expect(exec(B.name, "systemctl is-active cloudnet").out.trim()).toBe("active");
    expect(await jobs.sayToJob(net.id, ids[B.name], "now", admin)).toBe(true);
    expect(await ended()).toMatchObject({ kind: "remove", state: "done", errorNodes: [] });

    expect(exec(B.name, "systemctl is-active cloudnet").out.trim()).not.toBe("active");
    expect(exec(B.name, "ip link show aethera0").status).not.toBe(0);
    for (const m of [A, C]) expect(await gets(B.name, await address(m.name), 1410)).toBe(false);
    expect(own).toBe(await address(A.name));
    await until("its runner is out", async () => (await nodes.listNodes()).every((n) => n.id !== ids[B.name]), MINUTE);
    expect([A, C].map((m) => startedAt(m.name))).toEqual(before);
    for (const m of [A, C]) expect(ok(exec(m.name, "ufw status"), "ufw")).not.toContain(B.ip);
    expect((await shown()).nodes.map((n) => [n.name, n.link])).toEqual([A, C].map((m) => [m.name.slice(-4), "connected"]));
    await until("whole", async () => JSON.stringify(await lines()) === JSON.stringify({ ac: "connected" }), MINUTE);

    // The task only it could run is named with the commands, and they do it. Its new home is the one that leads now.
    const first = (await seen.clusterSeenBy(ids[A.name])).find((one) => one.head)!.cloudnetId;
    const commands = [`tasks task Solo add node ${first}`, `tasks task Solo remove node ${name}`];
    expect((await shown()).job?.orphans).toEqual([{ task: "Solo", commands }]);
    for (const line of commands) await typed(A.name, line);
    expect(await shown()).toMatchObject({ job: { orphans: [] }, orphans: [] });
    for (const m of [A, C]) {
      const task = JSON.parse(ok(exec(m.name, "cat /opt/cloudnet/local/tasks/Solo.json"), "cat")) as { associatedNodes: string[] };
      expect(task.associatedNodes, m.name).toEqual([first]);
    }
    removeMachine(B.name);
    await typed(A.name, `create by Echo 1 --start --node ${await client.cloudnetIdentity(ids[A.name])}`);
    await until("a service on the one left", async () => {
      states.forgetNetworkStates();
      return (await states.getNetworkState(net.id)).services.some((s) => s.phase === "running");
    }, 3 * MINUTE);
  }, 30 * MINUTE);

  it("11: a node that is revoked gets nothing from the other any more, without anyone else doing anything", async () => {
    const [a, b] = [await address(A.name), await address(C.name)];
    const key = ok(exec(C.name, "wg show aethera0 public-key"), "wg show").trim();
    const name = await client.cloudnetIdentity(ids[C.name]);
    expect(await gets(C.name, a, 1410)).toBe(true);
    const before = startedAt(A.name);

    await nodes.revokeNode(ids[C.name], admin);
    const since = Date.now();
    await until("shut out", async () => !(await gets(C.name, a, 1410)), MINUTE);
    console.log(`--- shut out ${(Date.now() - since) / 1000} s after the revoke`);
    // The machine itself is as it was, and tries.
    expect(exec(C.name, "systemctl is-active cloudnet").out.trim()).toBe("active");
    expect(ok(exec(C.name, "wg show aethera0 peers"), "wg show").trim()).not.toBe("");
    await until("the other says so", async () => (await shown()).stillIn.length === 0, MINUTE);
    expect(ok(exec(A.name, "wg show aethera0 peers"), "wg show").trim()).toBe("");
    const rules = ok(exec(A.name, "ufw status"), "ufw");
    expect(rules).not.toContain(C.ip);
    expect(rules).not.toContain(b);
    // Nor does anything on its disk bring it back: CloudNet's list went over its console, WireGuard's over the helper.
    expect(exec(A.name, `grep -rlF '${key}' /etc /var/lib --include='*.json' --include='*.conf'`).out.trim()).toBe("");
    await until("CloudNet's list", () => !ok(exec(A.name, "cat /opt/cloudnet/config.json"), "cat").includes(name), MINUTE);
    expect(startedAt(A.name)).toBe(before);
    for (const port of [1410, SERVICE_PORT, PAPER_PORT]) expect(await gets(C.name, a, port), `${port}`).toBe(false);
    expect(await gets(A.name, b, 1410)).toBe(false);

    await remove.removeFromNetwork(net.id, ids[C.name], admin, { wait: false });
    expect(await ended()).toMatchObject({ kind: "remove", state: "done" });
    expect(startedAt(A.name)).toBe(before);
  }, 60 * MINUTE);

  it("12: the one left goes back to 127.0.0.1, without WireGuard", async () => {
    await remove.backToStandalone(net.id, admin);
    expect(await ended()).toMatchObject({ kind: "standalone", state: "done" });
    expect(exec(A.name, "ip link show aethera0").status).not.toBe(0);
    expect(ok(exec(A.name, "ss -Hltn | grep ':1410 '"), "ss")).toMatch(/127\.0\.0\.1\]?:1410/);
    expect(ok(exec(A.name, "ufw status"), "ufw")).not.toMatch(/aethera-(wireguard|cluster)/);
    expect((await cloudnet.nodeClusterStatus(ids[A.name])).wireguard).toBeNull();
  }, 20 * MINUTE);
});
