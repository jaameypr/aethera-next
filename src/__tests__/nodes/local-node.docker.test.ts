import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { sha256Hex } from "@/host/protocol/codec";
import { MANIFEST_NAME, SIGNATURE_NAME, cloudnetAsset, manifestText } from "@/host/protocol/release";
import {
  LOCAL_PROOF_LABEL,
  LOCAL_PROOF_VOLUME,
  LOCAL_PROXY_PORT_DEFAULT,
  LOCAL_SERVICE_PORTS_DEFAULT,
  localProofText,
} from "@/host/rules/local-node";
import { ROUTER_BRIDGE } from "@/host/rules/routing";
import type { CloudnetInstall } from "@/lib/nodes/install-script";
import {
  CA_FILE,
  DEBIAN_IMAGE,
  NEIGHBOUR,
  NETWORK,
  NODE1,
  PANEL_HOSTS,
  PANEL_HOSTS_REMOTE,
  PANEL_PORT,
  cloudnetRunnerBinary,
  docker,
  exec,
  execAsync,
  machine,
  removeMachine,
  up,
  version,
  type Harness,
  type Run,
} from "./harness/harness";
import {
  BACKUPS,
  COMPOSE,
  DATA,
  SERVER_PORT,
  UPLOADS,
  askPanelHost,
  panelContainer,
  panelHost,
  removePanelHost,
  serverContainer,
  type PanelHost,
} from "./harness/panel-host";
import { TestPanel, installScriptWith, runnerRoutes, serveFiles } from "./harness/test-panel";
import { nodeMaker } from "./maker";
import type { ProjectLogAction } from "@/lib/db/models/project-log";

// The CloudNet node on the panel's own machine (--force-local), end to end,
// on a stand-in for that machine (harness/panel-host.ts): Docker, the panel's
// container, its real database and a server, and beside them the real
// CloudNet, Java, systemd and nftables, against the test panel over https.
// What the panel asks of its own machine is asked there, from inside its
// container, by the host code of this checkout.
//
// One row puts it in a cluster with a node on another machine, whose root
// then tries all it can: the panel's machine is what it must not get.
//
// Debian 12 runs every row; Ubuntu 22.04 and 24.04 (other systemds, other
// nftables) the install, the walls, the memory limit, the servers beside it,
// the ports, the router's way to the proxy, the cluster and the uninstall.
// Opt in: it downloads Docker, Java, CloudNet and Velocity, and takes half an
// hour or more.
//
//   NODES_TEST_LOCAL_NODE=1 npx vitest run src/__tests__/nodes/local-node.docker.test.ts

const ENABLED = process.env.NODES_TEST_LOCAL_NODE === "1";
const MINUTE = 60_000;
const RELEASE_PATH = "/test/cloudnet/";
const UPDATES_PATH = "/test/releases/";
/** All of CloudNet may have: enough for its node and two small proxies, and little enough to eat up in a row. */
const MEMORY_MB = 2560;
/** What all of CloudNet's work is in, with that limit. */
const SLICE = "system-aethera.slice";
const PROXY_PORT = LOCAL_PROXY_PORT_DEFAULT;
const [FROM, TO] = LOCAL_SERVICE_PORTS_DEFAULT;
/** The players' domain of the stand-in. */
const DOMAIN = "mc.example.com";
const PROOF_TEXT = "The panel did not find this install's proof in its own Docker";

/** The stand-in the test's panel runs on, as the mock below takes it. */
const here = vi.hoisted(() => ({ host: null as unknown }));

vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  const standIn = await import("./harness/panel-host");
  const codec = await import("@/host/protocol/codec");
  const rules = await import("@/host/rules/local-node");
  const ask = <T>(verb: string, args: string[] = [], input?: unknown): Promise<T> => {
    if (!here.host) throw new Error("No stand-in for the panel's machine is up");
    return standIn.askPanelHost<T>(here.host as PanelHost, verb, args, input);
  };
  const local = {
    ports: { check: (port: number) => ask("port-check", [String(port)]) },
    routing: { apply: (wish: unknown) => ask("routing-apply", [], wish), status: () => ask("routing-status") },
  } as unknown as import("@/lib/hosts").Host;
  return {
    ...real,
    getLocalHost: () => local,
    hostFor: (record: { host?: string | null } | null | undefined) => (real.isLocalHost(record) ? local : real.hostFor(record)),
    // As the real one: null while nobody answers.
    panelEngineId: () => ask<string | null>("engine-id").catch(() => null),
    isPanelMachine: async (nonce: string, token: string) => {
      const said = await ask<string | null>("volume-label", [rules.LOCAL_PROOF_VOLUME, rules.LOCAL_PROOF_LABEL]);
      return said !== null && said === codec.sha256Hex(rules.localProofText(nonce, token));
    },
  };
});

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let release: string;
interface TestRelease {
  version: string;
  sha256: { amd64: string; arm64: string };
  dir: string;
}
/** The runner that is installed, and a newer one that works. */
let first: TestRelease;
let next: TestRelease;
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
let cloudnet: typeof import("@/lib/nodes/cloudnet.service");
let client: typeof import("@/lib/networks/cloudnet-client");
let localNodes: typeof import("@/lib/nodes/local-node");
let localRoutes: typeof import("@/lib/networks/local-route.service");
let ports: typeof import("@/lib/services/port-check.service");
let presence: typeof import("@/lib/nodes/presence");
let updates: typeof import("@/lib/nodes/node-update.service");
let connect: typeof import("@/lib/networks/cluster-connect");
let jobs: typeof import("@/lib/networks/cluster-job");
let view: typeof import("@/lib/networks/cluster-view");
let firewall: typeof import("@/lib/networks/panel-machine-firewall");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
const admin = new mongoose.Types.ObjectId().toString();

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

/** The error code of a refused promise. */
async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return String((err as { code?: string }).code);
  }
  throw new Error("Not refused");
}

/** The audit's entries of `action`, their details. */
const audited = (action: ProjectLogAction) =>
  ProjectLogModel.find({ action })
    .sort({ _id: 1 })
    .lean()
    .then((logs) => logs.map((l) => l.details as Record<string, unknown>));

const row = async (nodeId: string) => (await nodes.listNodes()).find((n) => n.id === nodeId);

/** The CloudNet runner the panel pins, as the build of a release sets it. */
function pin(r: TestRelease) {
  process.env.AETHERA_CLOUDNET_RUNNER = `${r.version} ${r.sha256.amd64} ${r.sha256.arm64}`;
}

/** The bytes of a Minecraft client's server list ping for `host`: the handshake (next state 1) and the request. */
function pingBytes(host: string): Buffer {
  const name = Buffer.from(host);
  // Packet 0, protocol 767 as a varint, the name, port 25565, state 1.
  const body = Buffer.concat([Buffer.from([0x00, 0xff, 0x05, name.length]), name, Buffer.from([0x63, 0xdd, 0x01])]);
  return Buffer.concat([Buffer.from([body.length]), body, Buffer.from([0x01, 0x00])]);
}

describe.skipIf(!ENABLED)("a CloudNet node on the panel's own machine", () => {
  beforeAll(async () => {
    harness = up();
    // The CloudNet runner of this checkout, as two test releases signed with a throwaway key the runners hold.
    const keys = generateKeyPairSync("ed25519");
    const releaseKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
    release = mkdtempSync(path.join(os.tmpdir(), "aethera-local-node-"));
    const publish = (v: string, binary: string): TestRelease => {
      const dir = path.join(release, `v${v}`);
      mkdirSync(dir);
      const at = path.join(dir, cloudnetAsset("amd64"));
      copyFileSync(binary, at);
      // No arm64 executable is built here: its SHA-256 is one no file has.
      const sha256 = { amd64: createHash("sha256").update(readFileSync(at)).digest("hex"), arm64: "0".repeat(64) };
      const manifest = manifestText(v, sha256);
      writeFileSync(path.join(dir, MANIFEST_NAME), manifest);
      writeFileSync(path.join(dir, SIGNATURE_NAME), sign(null, Buffer.from(manifest), keys.privateKey));
      return { version: v, sha256, dir };
    };
    const now = version();
    const [, major, minor, patch] = /^(\d+)\.(\d+)\.(\d+)/.exec(now)!;
    const after = `${major}.${minor}.${Number(patch) + 1}-test.2`;
    first = publish(now, cloudnetRunnerBinary(now, { releaseKeyPem, name: "cloudnet-local" }));
    next = publish(after, cloudnetRunnerBinary(after, { releaseKeyPem, name: "cloudnet-local-next" }));
    const install: CloudnetInstall = {
      version: first.version,
      sha256: first.sha256,
      base: `${harness.panelUrl}${RELEASE_PATH.replace(/\/$/, "")}`,
      releaseKeyPem,
    };

    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.APP_PUBLIC_URL = harness.panelUrl;
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    delete process.env.AETHERA_LOCAL_HOST;
    pin(first);
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    cloudnet = await import("@/lib/nodes/cloudnet.service");
    client = await import("@/lib/networks/cloudnet-client");
    localNodes = await import("@/lib/nodes/local-node");
    localRoutes = await import("@/lib/networks/local-route.service");
    ports = await import("@/lib/services/port-check.service");
    presence = await import("@/lib/nodes/presence");
    updates = await import("@/lib/nodes/node-update.service");
    updates.watchRunnerUpdates();
    connect = await import("@/lib/networks/cluster-connect");
    jobs = await import("@/lib/networks/cluster-job");
    view = await import("@/lib/networks/cluster-view");
    firewall = await import("@/lib/networks/panel-machine-firewall");
    ({ NodeModel } = await import("@/lib/db/models/node"));
    ({ NetworkModel } = await import("@/lib/db/models/network"));
    ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
    panel = new TestPanel({
      host: harness.listenHost,
      port: PANEL_PORT,
      cert: harness.cert,
      key: harness.key,
      routes: [
        ...installScriptWith(install),
        ...serveFiles(RELEASE_PATH, first.dir),
        ...[first, next].flatMap((r) => serveFiles(`${UPDATES_PATH}v${r.version}/`, r.dir)),
        ...(await runnerRoutes()),
      ],
    });
    await panel.start();
  }, 30 * MINUTE);

  afterAll(async () => {
    await panel?.stop();
    presence?.forgetAll();
    delete process.env.AETHERA_LOCAL_HOST;
    await mongoose.disconnect();
    await mongo?.stop();
    if (release) rmSync(release, { recursive: true, force: true });
  }, 2 * MINUTE);

  describe.each(PANEL_HOSTS)("$name", (m) => {
    const full = m.name === "nodes-test-cn-panel";
    const onDebian = it.runIf(full);
    let nodeId = "";
    let network = { id: "", key: "" };
    /** An install token that is not used yet, for the node `nodeId`. */
    let token = "";
    let networkCount = 0;
    // The machines share the panel and its database: each has names of its own, as one a network gave up is held for it.
    const letter = "dju"[PANEL_HOSTS.indexOf(m)];
    const lobby = `lobby-${letter}`;
    /** The containers and the machine's own firewall before CloudNet came. */
    let containersBefore = "";
    let rulesBefore = "";

    const on = (script: string, what = script) => ok(exec(m.name, script), what);
    const script = (flags: string, timeoutMs = 10 * MINUTE) =>
      execAsync(m.name, `curl -fsSL ${harness.panelUrl}/api/nodes/install.sh | sh -s -- ${flags}`, { timeoutMs });
    const install = (t: string) =>
      execAsync(
        m.name,
        `${setup.cloudnetInstallCommand(harness.panelUrl, t, PROXY_PORT, { forceLocal: true })} --ca-cert ${CA_FILE} --accept-eula --memory ${MEMORY_MB}`,
        { timeoutMs: 25 * MINUTE },
      );

    /** A network of its own, and a node in it that waits for its install. */
    async function newNode(): Promise<{ nodeId: string; token: string; network: { id: string; key: string } }> {
      const { createNetwork } = await import("@/lib/networks/network.service");
      const n = `${++networkCount}${letter}`;
      const made = await createNetwork(`Local ${n}`, `local${n}`, await nodeMaker(admin));
      const added = await nodes.addNode(`local-${n}`, await nodeMaker(admin), { role: "cloudnet", network: { id: made.id } });
      return { nodeId: added.nodeId, token: added.token, network: { id: made.id, key: made.key } };
    }

    /** Each running container: its id, its start and its ports. */
    const containers = () =>
      on(
        "docker ps -q --no-trunc | xargs docker inspect -f '{{.Name}} {{.Id}} {{.State.StartedAt}} {{json .HostConfig.PortBindings}}' | sort",
        "the containers",
      );
    /** The rules of Docker, ufw and the owner: everything but CloudNet's own nftables table. */
    const rules = () => on("{ iptables-save; ip6tables-save; } 2>/dev/null | grep -v '^#' | sed 's/\\[[0-9:]*\\]//'", "the rules");
    /** What an install changes first, by part. */
    const machineState = () => ({
      users: on("getent passwd | sort; getent group | sort"),
      units: on("systemctl list-unit-files --no-legend --no-pager | awk '{ print $1, $2 }' | sort"),
      dropins: on("find /etc/systemd/system -name '*.conf' | sort"),
      tables: exec(m.name, "nft list tables 2>/dev/null | grep aethera").out,
      rules: rules(),
      containers: on("docker ps -a --no-trunc --format '{{.ID}} {{.Names}} {{.Image}}' | sort"),
      volumes: on("docker volume ls -q | sort"),
      folders: on("ls -d /opt/cloudnet* /etc/aethera-runner /var/lib/aethera* /usr/local/bin/aethera* 2>/dev/null; true"),
      rights: on(`stat -c '%n %a %u:%g' ${DATA} ${BACKUPS} ${UPLOADS} ${COMPOSE} ${COMPOSE}/.env`),
      packages: on("dpkg-query -W | sort"),
    });
    /** The address of Docker's bridge, where the panel's router reaches a proxy. */
    const bridge = () => on("docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}'").trim();
    const pidOf = (unit: string) => on(`systemctl show -p MainPID --value ${unit}`).trim();
    /** The addresses something listens at on a port, Java's IPv4-mapped form as IPv4. */
    const listening = (port: number) =>
      exec(m.name, `ss -Hltn 'sport = :${port}'`)
        .out.split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => line.trim().split(/\s+/)[3].replace(/^\[::ffff:([0-9.]+)\]/, "$1"));

    /** What another machine on the network is answered on the stand-in's 25565 for a hostname. */
    const ping = (hostname: string) => {
      const octal = [...pingBytes(hostname)].map((b) => `\\${b.toString(8).padStart(3, "0")}`).join("");
      // Its side stays open for a while, as a client's does: a router drops one that says it is done.
      return exec(NODE1.name, `{ printf '${octal}'; sleep 2; } | nc -w 5 ${m.ip} 25565 2>/dev/null`).out;
    };
    /** Whether a TCP connection from `from` (a machine, or a network namespace of this one) gets through within three seconds. */
    const gets = (from: string, at: string, port: number, inside = "") =>
      exec(from, `${inside} timeout 3 bash -c 'exec 3<>/dev/tcp/${at}/${port}'`).status === 0;
    /** curl's exit code for a user of this machine: 7 is no connection. */
    const reach = (user: string, url: string) =>
      exec(m.name, `runuser -u ${user} -- curl -s -o /dev/null --http0.9 --max-time 10 '${url}'`).status;
    /** The other node of this network, on a machine of its own (row 14b). */
    let remoteId = "";
    const serverAnswers = () => exec(NODE1.name, `nc -w 5 ${m.ip} ${SERVER_PORT} </dev/null`).out.includes("here");

    /** Enrolls a runner that claims to be on the panel's machine, as anybody's program could: past the script. */
    const claims = (t: string, nonce: string): Promise<Run> => {
      const claim = JSON.stringify({ nonce, proxyPort: PROXY_PORT, servicePorts: [FROM, TO], memoryMaxMb: MEMORY_MB });
      return execAsync(
        m.name,
        [
          `curl -fsS -o /tmp/claims ${harness.panelUrl}${RELEASE_PATH}${cloudnetAsset("amd64")} && chmod 0755 /tmp/claims || exit 90`,
          "rm -rf /tmp/claims-state /tmp/claims-lib && install -d -m 0700 -o nobody /tmp/claims-state || exit 91",
          // The library the script would have installed, beside it: nothing is installed here.
          "mkdir -m 0755 /tmp/claims-lib && cd /tmp/claims-lib && apt-get download -qq libatomic1 >/dev/null 2>&1 && dpkg -x ./*.deb . || exit 92",
          'lib=$(dirname "$(find /tmp/claims-lib -name "libatomic.so.1" | head -n 1)"); cd /',
          `AETHERA_INSTALL_TOKEN=${t} AETHERA_RUNNER_STATE=/tmp/claims-state AETHERA_LOCAL_NODE='${claim}' NODE_EXTRA_CA_CERTS=${CA_FILE} LD_LIBRARY_PATH=$lib \\`,
          `  runuser -u nobody -- /tmp/claims enroll --panel ${harness.panelUrl} 2>&1`,
          "s=$?; rm -rf /tmp/claims /tmp/claims-state /tmp/claims-lib; exit $s",
        ].join("\n"),
        { timeoutMs: 2 * MINUTE },
      );
    };
    const proofVolume = (nonce: string, t: string) =>
      on(`docker volume create --label ${LOCAL_PROOF_LABEL}=${sha256Hex(localProofText(nonce, t))} ${LOCAL_PROOF_VOLUME}`);
    const noProofVolume = () => on(`docker volume rm ${LOCAL_PROOF_VOLUME}`);
    const reasons = async () => (await audited("NODE_ENROLL_REFUSED")).map((d) => d.reason);

    /** Whether `user` reads, lists or writes `at`; with `pid`, as the unit of that process sees the machine. */
    const getsAt = (user: string, at: string, pid = "") =>
      exec(
        m.name,
        `${pid ? `nsenter -t ${pid} -m -- ` : ""}runuser -u ${user} -- sh -c 'if [ -d "$0" ]; then ls "$0/" >/dev/null 2>&1 || [ -w "$0" ]; else head -c 1 "$0" >/dev/null 2>&1 || [ -w "$0" ]; fi' ${at}`,
      ).status === 0;

    /** Neither of the two users gets at anything of the panel's, on the machine or in its unit. */
    function walledOff() {
      const mongod = `/proc/${on("docker inspect -f '{{.State.Pid}}' aethera-mongo").trim()}/environ`;
      const panels = [
        "/var/run/docker.sock",
        "/run/containerd/containerd.sock",
        "/var/lib/docker",
        "/var/lib/containerd",
        DATA,
        `${DATA}/demo-one/server.properties`,
        BACKUPS,
        UPLOADS,
        COMPOSE,
        `${COMPOSE}/.env`,
        mongod,
      ];
      for (const at of panels) expect(exec(m.name, `test -e ${at}`).status, `${at} is there`).toBe(0);
      expect(getsAt("root", `${COMPOSE}/.env`), "the check itself").toBe(true);
      for (const [user, unit, more] of [
        ["cloudnet", "cloudnet.service", ["/var/lib/aethera-runner", "/var/lib/aethera-runner/cloudnet-rest.json", "/run/aethera-cloudnet-helper.sock"]],
        ["aethera-runner", "aethera-runner.service", []],
      ] as const) {
        const pid = pidOf(unit);
        expect(pid).toMatch(/^[1-9]\d*$/);
        // The check tells a file this user may read from one it may not, in its unit as well.
        expect(getsAt(user, "/etc/hostname"), user).toBe(true);
        expect(getsAt(user, "/etc/hostname", pid), unit).toBe(true);
        for (const at of [...panels, ...more]) {
          expect(getsAt(user, at), `${user}: ${at}`).toBe(false);
          expect(getsAt(user, at, pid), `${unit}: ${at}`).toBe(false);
        }
        const uid = Number(on(`id -u ${user}`));
        expect(uid).toBeGreaterThanOrEqual(700);
        expect(uid).toBeLessThanOrEqual(899);
        expect(on(`id -G ${user}`).trim()).toBe(on(`id -g ${user}`).trim());
        // No container has a process of that number, which would be the same user to the kernel.
        const theirs = on("for c in $(docker ps -q); do docker top $c -eo uid,gid | tail -n +2; done").trim().split(/\s+/).map(Number);
        expect(theirs.length).toBeGreaterThan(2);
        expect(theirs).not.toContain(uid);
      }
    }

    /** CloudNet reaches its own ports, name service and the internet, its runner the REST API: nothing else of this machine. */
    function reachOnlyTheirs(own = "127.0.0.1") {
      const mongod = on("docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' aethera-mongo").trim();
      for (const url of [
        "http://127.0.0.1:27017/",
        "http://127.0.0.1:3000/",
        `http://127.0.0.1:${SERVER_PORT}/`,
        `http://${m.ip}:${SERVER_PORT}/`,
        `http://${bridge()}:${SERVER_PORT}/`,
        `http://${mongod}:27017/`,
      ]) {
        expect(reach("root", url), `root: ${url}`).toBe(0);
        for (const user of ["cloudnet", "aethera-runner"]) expect(reach(user, url), `${user}: ${url}`).toBe(7);
      }
      for (const user of ["cloudnet", "aethera-runner"]) {
        expect(reach(user, `http://[::1]:${SERVER_PORT}/`), user).toBe(7);
        expect(reach(user, "http://127.0.0.1:2812/api/v3/node"), user).toBe(0);
      }
      // The node port is CloudNet's alone.
      expect(exec(m.name, `runuser -u cloudnet -- bash -c 'exec 3<>/dev/tcp/${own}/1410'`).status).toBe(0);
      expect(exec(m.name, `runuser -u aethera-runner -- bash -c 'exec 3<>/dev/tcp/${own}/1410'`).status).not.toBe(0);
    }
    const wallsSaid = async () => (await localRoutes.localRouteOf(network, true))?.setup?.walls;

    /** Installs the node `token` is for, or a new one, until the panel shows it online. */
    async function installs() {
      if (!token) ({ nodeId, token, network } = await newNode());
      const run = await install(token);
      token = "";
      expect(run.out).toContain("Done: this node shows as online in the panel.");
      expect(run.status).toBe(0);
      await until("online", async () => (await row(nodeId))?.online === true, 2 * MINUTE);
      await until("CloudNet's version", async () => (await row(nodeId))?.cloudnetVersion != null, 2 * MINUTE);
    }

    /** Nothing of the node is left but CloudNet's data (`kept`), and the panel's part of the machine is as it was. */
    function removed(kept: boolean) {
      expect(exec(m.name, "getent passwd aethera-runner || getent passwd cloudnet || getent group aethera-runner || getent group cloudnet").status).not.toBe(0);
      const left = "find /etc/systemd/system /usr/local/bin /usr/local/lib /etc/aethera-runner /var/lib/aethera-runner /var/lib/aethera 2>/dev/null | grep -E 'aethera|cloudnet' || true";
      const backups = "/var/lib/aethera/cloudnet-backups";
      expect(on(left).trim().split("\n").filter(Boolean)).toEqual(kept ? ["/var/lib/aethera", backups, `${backups}/AETHERA-KEPT.txt`] : []);
      expect(exec(m.name, "nft list tables | grep aethera").status).not.toBe(0);
      expect(exec(m.name, "ip link show aethera0").status).not.toBe(0);
      // No rule for a single user on the panel's folders, and the rights they had.
      expect(on(`getfacl -cpn ${DATA} ${BACKUPS} ${UPLOADS} ${COMPOSE} | grep -E '^(user:[0-9]|mask)' || true`).trim()).toBe("");
      expect(on(`stat -c '%a' ${DATA} ${BACKUPS} ${UPLOADS} ${COMPOSE}`).trim().split("\n")).toEqual(["755", "755", "755", "755"]);
      expect(exec(m.name, "test -e /opt/cloudnet").status === 0).toBe(kept);
      if (kept) expect(on(`stat -c '%a %U:%G' /opt/cloudnet ${backups}`).trim().split("\n")).toEqual(["700 root:root", "700 root:root"]);
      expect(containers()).toBe(containersBefore);
      expect(serverAnswers()).toBe(true);
    }

    beforeAll(() => {
      here.host = m;
    });
    afterAll(() => {
      here.host = null;
      delete process.env.AETHERA_LOCAL_HOST;
      removePanelHost(m);
      removeMachine(PANEL_HOSTS_REMOTE.name);
    }, 3 * MINUTE);
    // A row that fails shows what the runner and CloudNet said.
    beforeEach(({ onTestFailed }) => {
      onTestFailed(() => {
        const said = exec(
          m.name,
          "journalctl -a --no-pager -o short-precise -u aethera-runner -u cloudnet -u aethera-cloudnet-net -u 'aethera-cloudnet-helper@*' -n 80 2>&1; systemctl --no-pager status aethera-runner cloudnet aethera-cloudnet-net 2>&1 | head -n 40; journalctl -n 15 --no-pager -u aethera-cloudnet-walls -u aethera-wireguard 2>&1; docker ps -a 2>&1; nft list table inet aethera_cloudnet 2>&1",
        );
        console.log(`--- ${m.name}: what the node said\n${said.out}`);
      });
    });

    it("1: the panel's machine, with its database and a server", async () => {
      // As a panel that never routed: the machine before this one had a domain.
      const { SystemSettingsModel } = await import("@/lib/db/models/system-settings");
      await SystemSettingsModel.updateOne({ key: "system" }, { $unset: { playersDomain: 1 } });
      (await import("@/lib/routing/routes-sync")).forgetRoutes("local");
      await panelHost(m, harness.panelUrl);
      expect(await ports.findPortUse({ host: null, ports: [SERVER_PORT] })).toEqual({ port: SERVER_PORT, protocol: "tcp", by: "container" });
      expect(await localNodes.localNode()).toBeNull();
      containersBefore = containers();
      rulesBefore = rules();
      expect(containersBefore.trim().split("\n")).toHaveLength(3);
    }, 40 * MINUTE);

    onDebian("2: without --force-local the install is refused, says so, and changes nothing", async () => {
      ({ nodeId, token, network } = await newNode());
      const before = machineState();
      const run = await execAsync(m.name, `${setup.cloudnetInstallCommand(harness.panelUrl, token, 25565)} --ca-cert ${CA_FILE} --accept-eula`, {
        timeoutMs: 5 * MINUTE,
      });
      expect(run.out).toContain("This is the panel's machine. A CloudNet node needs a machine of its own.");
      expect(run.out).toContain("--force-local");
      expect(run.status).toBe(1);
      expect(machineState()).toEqual(before);
    }, 10 * MINUTE);

    onDebian("3: --force-local where the panel is not, and a claim without its proof, are refused; the token is still good", async () => {
      const before = machineState();
      on("docker rename aethera-app elsewhere");
      try {
        const run = await install(token);
        expect(run.out).toContain("--force-local is for the machine the panel runs on, and the panel is not here.");
        expect(run.status).toBe(1);
      } finally {
        on("docker rename elsewhere aethera-app");
      }
      expect(machineState()).toEqual(before);

      // Right in every way but for the proof in the panel's Docker: none, then that of another install.
      const nonce = randomBytes(32).toString("base64url");
      const none = await claims(token, nonce);
      expect(none.out).toContain(PROOF_TEXT);
      expect(none.status).not.toBe(0);
      proofVolume(nonce, "A".repeat(43));
      try {
        const others = await claims(token, nonce);
        expect(others.out).toContain(PROOF_TEXT);
        expect(others.status).not.toBe(0);
      } finally {
        noProofVolume();
      }
      expect(await reasons()).toEqual(["local-proof", "local-proof"]);
      expect((await row(nodeId))?.state).toBe("pending");
      expect(machineState()).toEqual(before);
    }, 15 * MINUTE);

    onDebian("4: a server that has one of CloudNet's ports keeps it, also while it is stopped", async () => {
      serverContainer(m, "two", 44960, "created");
      const before = machineState();
      const run = await install(token);
      expect(run.out).toContain("Port 44960 is taken by the container aethera-mc-demo-two.");
      expect(run.status).toBe(1);
      expect(machineState()).toEqual(before);
      // On another port it is in nobody's way: row 5 goes through.
      serverContainer(m, "two", 25571, "created");
    }, 10 * MINUTE);

    it("5: the force install works: online, marked, its proof gone", async () => {
      await installs();
      expect((await row(nodeId))?.local).toEqual({ proxyPort: PROXY_PORT, servicePorts: [FROM, TO], memoryMaxMb: MEMORY_MB });
      const { listNodesOfNetwork } = await import("@/lib/networks/network-nodes");
      expect(await listNodesOfNetwork(network.id)).toEqual([expect.objectContaining({ id: nodeId, local: true, online: true })]);
      expect((await audited("NODE_ADDED")).filter((d) => d.nodeId === nodeId)).toEqual([
        expect.objectContaining({ local: true, proxyPort: PROXY_PORT, servicePorts: [FROM, TO], memoryMaxMb: MEMORY_MB }),
      ]);
      expect(exec(m.name, `docker volume inspect ${LOCAL_PROOF_VOLUME}`).status).not.toBe(0);
      // The node itself on 127.0.0.1; the one other address CloudNet knows by a name is Docker's bridge.
      const config = JSON.parse(on("cat /opt/cloudnet/config.json")) as Record<string, unknown>;
      expect(config.hostAddress).toBe("127.0.0.1");
      expect(config.ipAliases).toEqual({ public: bridge() });
    }, 40 * MINUTE);

    it("6: CloudNet's two users get at nothing of the panel's, and have no number a container has", () => {
      walledOff();
    }, 10 * MINUTE);

    it("7: CloudNet and its runner reach their own ports, name service and the internet, and nothing else of this machine", () => {
      reachOnlyTheirs();
      expect(exec(m.name, "runuser -u cloudnet -- getent ahosts deb.debian.org").status).toBe(0);
      expect(reach("cloudnet", "https://deb.debian.org/")).toBe(0);
    }, 5 * MINUTE);

    it("7b: the rules come back by themselves when another program takes them away, and the node's page says so", async () => {
      const table = () => exec(m.name, "nft list table inet aethera_cloudnet").status === 0;
      await until("the node's word on them", async () => (await wallsSaid())?.state === "kept", MINUTE);
      expect(await wallsSaid()).toEqual({ state: "kept", lostAt: null });
      const gone = Date.now();
      on("nft delete table inet aethera_cloudnet");
      // This is what they keep away.
      expect(reach("aethera-runner", "http://127.0.0.1:27017/")).toBe(0);
      await until("the rules", table, MINUTE);
      console.log(`--- ${m.name}: the rules were back ${Math.round((Date.now() - gone) / 1000)} s after they were taken away`);
      expect(reach("aethera-runner", "http://127.0.0.1:27017/")).toBe(7);
      await until("the page says so", async () => (await wallsSaid())?.lostAt != null, MINUTE);
      expect((await wallsSaid())!.state).toBe("kept");
      expect((await wallsSaid())!.lostAt! * 1000).toBeGreaterThan(gone - 5000);

      const rulesFile = "/etc/aethera-runner/cloudnet.nft";
      on(`mv ${rulesFile} ${rulesFile}.away`);
      try {
        await until("the page says they do not load", async () => (await wallsSaid())?.state === "failed", 2 * MINUTE);
        // What stood stays.
        expect(table()).toBe(true);
      } finally {
        on(`mv ${rulesFile}.away ${rulesFile}`);
      }
      await until("the page says they stand", async () => (await wallsSaid())?.state === "kept", 2 * MINUTE);
    }, 10 * MINUTE);

    it("8: CloudNet's memory has an end, and only its own processes meet it", async () => {
      const group = `/sys/fs/cgroup${on("systemctl show -p ControlGroup --value cloudnet.service").trim()}`;
      const slice = `/sys/fs/cgroup${on(`systemctl show -p ControlGroup --value ${SLICE}`).trim()}`;
      expect(group.startsWith(`${slice}/`), group).toBe(true);
      expect(on(`cat ${slice}/memory.max`).trim()).toBe(String(MEMORY_MB * 1024 * 1024));
      const kills = () => Number(on(`awk '$1 == "oom_kill" { print $2 }' ${slice}/memory.events`));
      const killsBefore = kills();
      const pid = pidOf("cloudnet.service");
      const started = Date.now();
      // As a service of CloudNet's that eats memory without an end: in its
      // unit, and as ready to be ended as all that CloudNet starts.
      await execAsync(m.name, `echo $$ > ${group}/cgroup.procs && echo 500 > /proc/self/oom_score_adj && exec runuser -u cloudnet -- tail /dev/zero`, { timeoutMs: 5 * MINUTE });
      console.log(`--- ${m.name}: ${MEMORY_MB} MB were eaten up in ${Math.round((Date.now() - started) / 1000)} s`);
      expect(kills()).toBeGreaterThan(killsBefore);
      expect(on("systemctl is-active cloudnet").trim()).toBe("active");
      expect(pidOf("cloudnet.service")).toBe(pid);
      expect(containers()).toBe(containersBefore);
      expect(on("docker exec aethera-mongo mongosh --quiet -u aethera -p db-secret --eval 'db.runCommand({ ping: 1 }).ok'").trim()).toBe("1");
      expect(on("curl -s --max-time 5 http://127.0.0.1:3000/")).toBe("panel");
      await until("online", () => presence.isOnline(nodeId), 2 * MINUTE);

      // Should the kernel end CloudNet's own process, its launcher ends too, and says all went well: it is started again.
      on(`kill -9 $(pgrep -P ${pid} java)`);
      await until("CloudNet again", () => exec(m.name, "systemctl is-active cloudnet").status === 0 && pidOf("cloudnet.service") !== pid, 2 * MINUTE);
      await until("its REST API", () => listening(2812).length > 0, 5 * MINUTE);
      expect(containers()).toBe(containersBefore);
    }, 25 * MINUTE);

    it("9: the servers run on with their ports, and the machine's firewall is as it was", () => {
      expect(containers()).toBe(containersBefore);
      expect(serverAnswers()).toBe(true);
      expect(rules()).toBe(rulesBefore);
      // The install brings no ufw here.
      expect(exec(m.name, "command -v ufw").status).not.toBe(0);
    });

    it("10: no server gets a port of CloudNet's; its services get theirs; another port shows", async () => {
      for (const port of [FROM, TO, PROXY_PORT, 2812]) {
        expect(await refusal(ports.assertPortsFree({ host: null, ports: [port] })), String(port)).toBe("PORT_IN_USE");
      }
      // A proxy as the network's page says it, and a second one in the place of a server.
      for (const line of [
        "tasks create Proxy VELOCITY",
        "tasks task Proxy set maxHeapMemory 128",
        ...localRoutes.proxyCommands(PROXY_PORT),
        "version installtemplate local:Proxy/default velocity latest",
        "tasks create Inner VELOCITY",
        "tasks task Inner set maxHeapMemory 128",
        `tasks task Inner set startPort ${FROM}`,
        "version installtemplate local:Inner/default velocity latest",
      ]) {
        await client.cloudnetCommand(nodeId, line);
      }
      const templates = "/opt/cloudnet/local/templates";
      await until("Velocity", () => exec(m.name, `ls ${templates}/Proxy/default/*.jar ${templates}/Inner/default/*.jar`).status === 0, 5 * MINUTE);
      // CloudNet keeps one of each running, also after a restart of the machine.
      for (const task of ["Proxy", "Inner"]) await client.cloudnetCommand(nodeId, `tasks task ${task} set minServiceCount 1`);
      await until("the proxy and the service", () => listening(PROXY_PORT).length > 0 && listening(FROM).length > 0, 5 * MINUTE);
      expect(listening(PROXY_PORT)).toEqual([`${bridge()}:${PROXY_PORT}`]);
      expect(listening(FROM)).toEqual([`127.0.0.1:${FROM}`]);

      // A program of CloudNet's user on a port it should not have: the panel names it.
      on(
        "runuser -u cloudnet -- perl -MIO::Socket::INET -e '$s = IO::Socket::INET->new(Listen => 1, LocalAddr => \"127.0.0.1\", LocalPort => 30123) or die; sleep 300' >/dev/null 2>&1 &",
        "a listener outside the ports",
      );
      await until("the listener", () => listening(30123).length > 0, 10_000);
      const list = await cloudnet.listNodePorts(nodeId);
      on("pkill -u cloudnet -x perl");
      // Where systemd can, the unit's processes cannot even open such a port, but their own and "any free one".
      if (on("systemctl --version").includes("+BPF_FRAMEWORK")) {
        const opens = (port: number) =>
          exec(
            m.name,
            `echo $$ > /sys/fs/cgroup$(systemctl show -p ControlGroup --value cloudnet.service)/cgroup.procs && exec runuser -u cloudnet -- perl -MIO::Socket::INET -e 'exit(IO::Socket::INET->new(Listen => 1, LocalAddr => "127.0.0.1", LocalPort => ${port}) ? 0 : 7)'`,
          ).status;
        expect([30123, 25565, FROM - 1, TO + 1].map(opens)).toEqual([7, 7, 7, 7]);
        expect([0, FROM + 9, TO].map(opens)).toEqual([0, 0, 0]);
      }
      expect(list.local).toEqual({ proxyPort: PROXY_PORT, servicePorts: [FROM, TO], proxyAddress: bridge(), outside: [30123] });
      // The firewall is the owner's: nothing is opened from the panel.
      expect(await refusal(cloudnet.openNodePort(nodeId, { port: 25580, proto: "tcp" }, admin))).toBe("FIREWALL_NOT_OURS");
    }, 20 * MINUTE);

    onDebian("11: a second node on the panel's machine is refused, by the script and by the panel", async () => {
      const second = await newNode();
      const run = await install(second.token);
      expect(run.out).toContain("CloudNet is installed here already.");
      expect(run.status).toBe(1);

      // Past the script, with a proof that is right.
      const nonce = randomBytes(32).toString("base64url");
      proofVolume(nonce, second.token);
      try {
        const claim = await claims(second.token, nonce);
        expect(claim.out).toContain("This panel has a CloudNet node on its machine already");
        expect(claim.status).not.toBe(0);
      } finally {
        noProofVolume();
      }
      expect((await reasons()).at(-1)).toBe("local-taken");
      expect((await localNodes.localNode())?.id).toBe(nodeId);
      expect((await row(nodeId))?.online).toBe(true);
      await nodes.revokeNode(second.nodeId, admin);
    }, 10 * MINUTE);

    it("12: the panel's router passes the network's hostname on to its proxy, and no other name; nobody else reaches it", async () => {
      const { setPlayersDomain } = await import("@/lib/routing/routing.service");
      await setPlayersDomain("local", DOMAIN, admin);
      await localRoutes.setLocalRoute(network, admin, { name: lobby, proxyProtocol: false });
      await until("the route", async () => (await localRoutes.localRouteOf(network, false))?.route.live === true, 5 * MINUTE);
      expect((await localRoutes.localRouteOf(network, false))?.route).toMatchObject({ hostname: `${lobby}.${DOMAIN}`, reason: null, why: null });
      await until("Velocity's answer", () => ping(`${lobby}.${DOMAIN}`).includes("Velocity"), MINUTE);
      expect(ping(`other.${DOMAIN}`)).not.toContain("Velocity");
      // Past the router it is closed: at the machine's own address, and at
      // the bridge's for a neighbour who sends what is for that one here.
      expect(exec(NODE1.name, `nc -z -w 3 ${m.ip} ${PROXY_PORT}`).status).not.toBe(0);
      const neighbour = docker(
        [
          "run", "--rm", "--name", NEIGHBOUR, "--cap-add", "NET_ADMIN", "--network", NETWORK, "alpine:3.20", "sh", "-c",
          [
            `ip route add ${bridge()}/32 via ${m.ip} || exit 40`,
            // The way there works: the server's published port answers at that address.
            `nc -w 5 ${bridge()} ${SERVER_PORT} </dev/null | grep -q here || exit 41`,
            `nc -z -w 5 ${bridge()} ${PROXY_PORT} && exit 42`,
            "exit 0",
          ].join("\n"),
        ],
        { timeoutMs: 3 * MINUTE },
      );
      expect(neighbour.status, neighbour.out).toBe(0);
      // Nor does a container that is not on the router's network, and the
      // services' ports there are for the machine alone, also from that network.
      on(
        [
          // A file: systemd would take the $ of a program on its command line for variables.
          "cat > /tmp/listener.pl <<'PERL'",
          "use IO::Socket::INET;",
          `my $s = IO::Socket::INET->new(Listen => 5, LocalAddr => "${bridge()}", LocalPort => ${FROM + 6}, ReuseAddr => 1) or exit 3;`,
          'while (my $c = $s->accept) { print $c "here\\n"; close $c }',
          "PERL",
          "systemd-run --quiet --unit=test-listener perl /tmp/listener.pl",
        ].join("\n"),
      );
      try {
        await until("the listener", () => listening(FROM + 6).length > 0, 10_000);
        const reaches = (network: string, port: number) =>
          exec(
            m.name,
            `docker run --rm --network ${network} node:26-slim node -e 'const s = require("net").connect(${port}, "${bridge()}", () => process.exit(0)); s.on("error", () => process.exit(1)); s.setTimeout(4000, () => process.exit(1))'`,
            { timeoutMs: MINUTE },
          ).status === 0;
        expect(on(`docker network inspect aethera-router-net -f '{{index .Options "com.docker.network.bridge.name"}}'`).trim()).toBe(ROUTER_BRIDGE);
        expect(reaches("aethera-router-net", PROXY_PORT)).toBe(true);
        expect(reaches("bridge", PROXY_PORT)).toBe(false);
        expect(reaches("aethera-router-net", FROM + 6)).toBe(false);
        expect(reaches("bridge", FROM + 6)).toBe(false);
        expect(exec(m.name, `timeout 5 perl -MIO::Socket::INET -e 'exit(IO::Socket::INET->new("${bridge()}:${FROM + 6}") ? 0 : 1)'`).status).toBe(0);
        // The machine's own connections to a container still get their answers, whatever port they come from.
        const app = on(`docker inspect -f '{{range .NetworkSettings.Networks}}{{println .IPAddress}}{{end}}' aethera-app`).trim().split("\n")[0];
        expect(exec(m.name, `curl -sS -o /dev/null --max-time 10 --local-port ${FROM + 20} http://${app}:3000/`).status).toBe(0);
      } finally {
        on("systemctl stop test-listener 2>/dev/null; rm -f /tmp/listener.pl");
      }
      // The router is one of the panel's containers from here on.
      containersBefore = containers();
    }, 15 * MINUTE);

    it("12b: CloudNet's ports are shut at every address of the machine, IPv6 and UDP too", async () => {
      // A machine on another network of this one's, IPv4 and IPv6: a namespace with a wire to it.
      on(
        [
          "set -e",
          "sysctl -qw net.ipv6.conf.all.disable_ipv6=0 net.ipv6.conf.default.disable_ipv6=0",
          "ip netns add test-out && ip link add test-in type veth peer name test-far netns test-out",
          "ip addr add 10.99.0.1/24 dev test-in && ip link set test-in up && ip -6 addr add fd99::1/64 dev test-in nodad",
          "ip -n test-out addr add 10.99.0.2/24 dev test-far && ip -n test-out link set test-far up && ip -n test-out -6 addr add fd99::2/64 dev test-far nodad",
          "ip -n test-out route add default via 10.99.0.1",
          // Two programs at every address: one on a port of CloudNet's, one next to them.
          "cat > /tmp/any.pl <<'PERL'",
          "use Socket qw(:all);",
          "my ($kind, $port) = @ARGV;",
          'socket(my $s, AF_INET6, $kind eq "tcp" ? SOCK_STREAM : SOCK_DGRAM, 0) or die $!;',
          "setsockopt($s, SOL_SOCKET, SO_REUSEADDR, 1);",
          "bind($s, pack_sockaddr_in6($port, IN6ADDR_ANY)) or die $!;",
          'if ($kind eq "tcp") { listen($s, 5); while (accept(my $c, $s)) { print $c "here\\n"; close $c } }',
          "while (defined(recv($s, my $b, 512, 0))) { open(my $f, '>>', '/tmp/any-heard'); print $f \"$port $b\\n\"; close $f }",
          "PERL",
          "rm -f /tmp/any-heard",
          ...[FROM + 6, FROM - 1].flatMap((port) =>
            ["tcp", "udp"].map((kind) => `systemd-run --quiet --unit=test-any-${kind}-${port} perl /tmp/any.pl ${kind} ${port}`),
          ),
        ].join("\n"),
        "a machine on another network",
      );
      try {
        await until("the listeners", () => listening(FROM + 6).length > 0 && listening(FROM - 1).length > 0, 10_000);
        const out = "ip netns exec test-out";
        const addresses = ["10.99.0.1", "fd99::1", bridge(), m.ip];
        for (const at of addresses) {
          expect(gets(m.name, at, FROM - 1, out), `${at}: the port next to CloudNet's`).toBe(true);
          expect(gets(m.name, at, FROM + 6, out), `${at}: a port of CloudNet's`).toBe(false);
          for (const port of [FROM - 1, FROM + 6]) exec(m.name, `${out} bash -c 'echo -n ${at} > /dev/udp/${at}/${port}'`);
        }
        expect(gets(NODE1.name, m.ip, FROM + 6)).toBe(false);
        for (const port of [1410, 2812, PROXY_PORT]) expect(gets(m.name, bridge(), port, out), String(port)).toBe(false);
        await until("the datagrams", () => exec(m.name, `grep -c '^${FROM - 1} ' /tmp/any-heard`).out.trim() === String(addresses.length), 10_000);
        expect(exec(m.name, `grep '^${FROM + 6} ' /tmp/any-heard`).out.trim()).toBe("");
      } finally {
        on(
          `for kind in tcp udp; do for port in ${FROM + 6} ${FROM - 1}; do systemctl stop test-any-$kind-$port 2>/dev/null; done; done; ip netns del test-out; ip link del test-in 2>/dev/null; rm -f /tmp/any.pl /tmp/any-heard`,
        );
      }
    }, 5 * MINUTE);

    onDebian("13: after a restart of the machine everything is back, in the right order", async () => {
      const run = docker(["restart", "-t", "120", m.name], { timeoutMs: 5 * MINUTE });
      expect(run.status, run.out).toBe(0);
      const units = "docker aethera-cloudnet-net cloudnet aethera-runner";
      await until("the units", () => exec(m.name, `systemctl is-active ${units}`).out.trim().split("\n").every((state) => state === "active"), 5 * MINUTE);
      await until("online", () => presence.isOnline(nodeId), 3 * MINUTE);
      const at = (unit: string, what: string) => Number(on(`systemctl show -p ${what} --value ${unit}`));
      const dockerUp = at("docker.service", "ActiveEnterTimestampMonotonic");
      const walls = at("aethera-cloudnet-net.service", "ActiveEnterTimestampMonotonic");
      const cloudnetUp = at("cloudnet.service", "ExecMainStartTimestampMonotonic");
      expect(dockerUp).toBeGreaterThan(0);
      expect(walls).toBeGreaterThanOrEqual(dockerUp);
      expect(cloudnetUp).toBeGreaterThanOrEqual(walls);
      on("nft list table inet aethera_cloudnet");
      await until("the proxy", () => listening(PROXY_PORT).includes(`${bridge()}:${PROXY_PORT}`), 5 * MINUTE);
      // The panel does this at its own start (event-listener): Docker alone leaves a router that was told to
      // read its routes again (a signal, and so "stopped by hand" to Docker) as it is.
      const { syncRoutes } = await import("@/lib/routing/routes-sync");
      await syncRoutes("local", { force: true });
      await until("the hostname", () => ping(`${lobby}.${DOMAIN}`).includes("Velocity"), 3 * MINUTE);
      containersBefore = containers();
      walledOff();
    }, 20 * MINUTE);

    onDebian("14: both updates of the runner work, and touch no container", async () => {
      on(
        [
          "set -e",
          `printf '[Service]\\nEnvironment=AETHERA_RELEASE_BASE=%s\\n' '${harness.panelUrl}${UPDATES_PATH.replace(/\/$/, "")}' > /etc/systemd/system/aethera-runner.service.d/test-releases.conf`,
          "systemctl daemon-reload && systemctl restart aethera-runner",
        ].join("\n"),
        "the test releases' address",
      );
      await new Promise((r) => setTimeout(r, 5000));
      await until("online", () => presence.isOnline(nodeId), MINUTE);
      const cloudnetWas = pidOf("cloudnet.service");
      // A bridge of the owner's with a name of Docker's since: neither update touches anything.
      on("ip link add br-lan type bridge");
      try {
        pin(next);
        const was = pidOf("aethera-runner.service");
        const byHand = await script("--role cloudnet --update");
        expect(byHand.out).toContain("br-lan is not the bridge of a Docker network");
        expect(byHand.status).toBe(1);
        await updates.startRunnerUpdate(nodeId, admin);
        await until("the refusal", async () => (await row(nodeId))?.update?.state === "failed", 2 * MINUTE);
        expect((await row(nodeId))?.update?.error).toContain("br-lan is named like a bridge of Docker's");
        expect(pidOf("aethera-runner.service")).toBe(was);
      } finally {
        on("ip link del br-lan");
      }
      pin(next);
      await updates.startRunnerUpdate(nodeId, admin);
      await until("the new version", async () => (await row(nodeId))?.runnerVersion === next.version, 3 * MINUTE);
      await until("the update's end", async () => !(await row(nodeId))?.update, 2 * MINUTE);

      // A folder a servers runner has here since: the update by hand shuts it too.
      on("mkdir -p /srv/aethera-new && chmod 0755 /srv/aethera-new && docker create --name aethera-runner -v /srv/aethera-new:/srv/aethera-new node:26-slim >/dev/null");
      try {
        pin(first);
        const run = await script("--role cloudnet --update");
        expect(run.out).toContain(`Done: the runner is ${first.version}.`);
        expect(run.out).toMatch(/CloudNet is kept out of: .*\/srv\/aethera-new/);
        expect(run.status).toBe(0);
        expect(getsAt("cloudnet", "/srv/aethera-new")).toBe(false);
      } finally {
        on("docker rm aethera-runner");
      }
      await until("its version", async () => (await row(nodeId))?.runnerVersion === first.version, 2 * MINUTE);
      await until("online", () => presence.isOnline(nodeId), MINUTE);
      expect(pidOf("cloudnet.service")).toBe(cloudnetWas);
      expect(containers()).toBe(containersBefore);
      walledOff();
    }, 20 * MINUTE);

    it("14b: in a cluster with a node on another machine: its services are reached, and whoever has that machine gets nothing else here", async () => {
      const far = PANEL_HOSTS_REMOTE;
      /** `gets`, but the panel in this process goes on meanwhile. */
      const way = async (from: string, at: string, port: number, inside = "") =>
        (await execAsync(from, `${inside} timeout 3 bash -c 'exec 3<>/dev/tcp/${at}/${port}'`, { timeoutMs: 30_000 })).status === 0;
      machine(far.name, DEBIAN_IMAGE, far.ip, { systemd: true, packages: ["openssh-server", "iproute2", "procps"] });
      ok(exec(far.name, "for unit in ssh.socket ssh.service; do if systemctl is-enabled --quiet $unit; then systemctl start $unit; fi; done"), "start SSH");
      const added = await nodes.addNode(`far-${letter}`, await nodeMaker(admin), { role: "cloudnet", network: { id: network.id } });
      remoteId = added.nodeId;
      const run = await execAsync(far.name, `${setup.cloudnetInstallCommand(harness.panelUrl, added.token, 25565)} --ca-cert ${CA_FILE} --accept-eula`, {
        timeoutMs: 20 * MINUTE,
      });
      expect(run.status, run.out).toBe(0);
      await until("the other node online", async () => (await row(remoteId))?.online === true, 2 * MINUTE);

      // Nobody knows by itself where the others reach this machine.
      expect(await refusal(connect.connectNode(network.id, remoteId, admin))).toBe("CLUSTER_NO_ENDPOINT");
      for (const [id, host] of [[nodeId, m.ip], [remoteId, far.ip]]) await view.setNodeEndpoint(network.id, id, admin, { host });

      // The owner's own firewall is on, and gets what Connect says, as it says it.
      on("export DEBIAN_FRONTEND=noninteractive; apt-get install -y -qq ufw >/dev/null && ufw --force enable >/dev/null", "ufw");
      const opened = firewall.panelFirewallCommands([far.ip], [FROM, TO]);
      expect(opened).toHaveLength(2);
      for (const command of opened) on(command);
      const owners = on("LC_ALL=C ufw show added");

      for (const task of ["Proxy", "Inner"]) await client.cloudnetCommand(nodeId, `tasks task ${task} set minServiceCount 0`);
      await connect.connectNode(network.id, remoteId, admin);
      await jobs.jobDone(network.id);
      const job = (await NetworkModel.findById(network.id).lean())!.cluster!.job!;
      expect(job).toMatchObject({ state: "done", error: null });
      const shown = async () => {
        globalThis.aetheraClustersSeen?.clear();
        return view.clusterView(network.id, { manage: true });
      };
      expect((await shown()).nodes.map((n) => [n.link, n.local !== null])).toEqual([["connected", true], ["connected", false]]);
      expect(on("LC_ALL=C ufw show added")).toBe(owners);

      const addressOf = async (id: string) => (await NodeModel.findById(id).lean())!.cluster!.address;
      const [own, theirs] = [await addressOf(nodeId), await addressOf(remoteId)];
      await until("the node port at the private address", () => listening(1410).includes(`${own}:1410`), MINUTE);
      expect(listening(1410)).toEqual([`${own}:1410`]);
      expect(listening(2812)).toEqual(["127.0.0.1:2812"]);

      // A service on each, and each reached from the other machine.
      await client.cloudnetCommand(nodeId, "cluster push templates local:Inner/default");
      await until("the template there", () => exec(far.name, "ls /opt/cloudnet/local/templates/Inner/default/*.jar").status === 0, 2 * MINUTE);
      for (const id of [nodeId, remoteId]) {
        await client.cloudnetCommand(nodeId, `create by Inner 1 --start --node ${await client.cloudnetIdentity(id)}`);
      }
      await client.cloudnetCommand(nodeId, `create by Proxy 1 --start --node ${await client.cloudnetIdentity(nodeId)}`);
      await until("the services", async () => (await way(far.name, own, FROM)) && (await way(m.name, theirs, FROM, "runuser -u cloudnet --")), 5 * MINUTE);
      expect(listening(FROM)).toEqual([`${own}:${FROM}`]);
      await until("the proxy", () => listening(PROXY_PORT).length > 0, 5 * MINUTE);
      expect(listening(PROXY_PORT)).toEqual([`${bridge()}:${PROXY_PORT}`]);
      expect((await shown()).reach).toEqual([]);
      // The owner's rule is what lets it in, where the firewall is on.
      on(opened[1].replace("ufw allow", "ufw delete allow"));
      expect(await way(far.name, own, FROM)).toBe(false);
      on(opened[1]);
      expect(await way(far.name, own, FROM)).toBe(true);
      // From here on our rules stand alone.
      on("ufw --force reset >/dev/null && ufw --force disable >/dev/null && rm -f /etc/ufw/*.rules.2*");

      // The walls are what they were, for the users here.
      reachOnlyTheirs(own);
      walledOff();
      for (const [user, at, through] of [
        ["cloudnet", theirs, true],
        ["aethera-runner", theirs, false],
        // Nobody of the network.
        ["cloudnet", `${own.split(".").slice(0, 3).join(".")}.200`, false],
      ] as const) {
        expect(await way(m.name, at, 1410, `runuser -u ${user} --`), `${user} to ${at}`).toBe(through);
      }
      // No container of the panel's gets onto the network's wire.
      const container = (at: string, port: number) =>
        exec(
          m.name,
          `docker run --rm node:26-slim node -e 'const s = require("net").connect(${port}, "${at}", () => process.exit(0)); s.on("error", () => process.exit(1)); s.setTimeout(4000, () => process.exit(1))'`,
          { timeoutMs: MINUTE },
        ).status === 0;
      expect(container(far.ip, 22)).toBe(true);
      expect(container(theirs, 1410)).toBe(false);

      // Its root, after someone took it over: every port of this machine over the wire, and what is behind this machine.
      const mongod = on("docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' aethera-mongo").trim();
      const key = ok(exec(far.name, "wg show aethera0 peers"), "wg show").trim();
      ok(
        exec(
          far.name,
          `wg set aethera0 peer '${key}' allowed-ips ${own}/32,${bridge()}/32,${mongod}/32 && ip route add ${bridge()}/32 dev aethera0 && ip route add ${mongod}/32 dev aethera0`,
        ),
        "the routes of one who has the other node",
      );
      const server = () => way(far.name, bridge(), SERVER_PORT);
      async function nothingMore() {
        expect(await way(far.name, own, 1410)).toBe(true);
        for (const port of [2812, PROXY_PORT, 3000, 27017, SERVER_PORT, FROM - 1]) expect(await way(far.name, own, port), `${own}:${port}`).toBe(false);
        for (const port of [PROXY_PORT, SERVER_PORT, FROM, 2812]) expect(await way(far.name, bridge(), port), `${bridge()}:${port}`).toBe(false);
        expect(await way(far.name, mongod, 27017)).toBe(false);
      }
      await nothingMore();
      // That way is there: without the rules a server's port answers. They come back with the peers in them.
      on("systemctl stop aethera-cloudnet-walls.timer && nft delete table inet aethera_cloudnet");
      try {
        expect(await server()).toBe(true);
      } finally {
        on("systemctl start aethera-cloudnet-walls.timer");
      }
      await until("the rules", async () => !(await server()), MINUTE);
      await nothingMore();

      await until("the hostname", () => ping(`${lobby}.${DOMAIN}`).includes("Velocity"), 3 * MINUTE);
      expect(containers()).toBe(containersBefore);
      await until("the cluster is whole", async () => (await shown()).nodes.every((n) => n.link === "connected"), 2 * MINUTE);
    }, 60 * MINUTE);

    it("15: the uninstall leaves the panel's machine as it was, and its place is free again", async () => {
      const gone = await script("--role cloudnet --uninstall --yes", 20 * MINUTE);
      expect(gone.out).toContain("Done: the CloudNet node is removed from this machine.");
      expect(gone.status).toBe(0);
      removed(true);
      const purged = await script("--role cloudnet --uninstall --purge --yes");
      expect(purged.out).toContain("Done: CloudNet's data is deleted.");
      expect(purged.status).toBe(0);
      removed(false);

      // In the panel: the hostname goes when the node is revoked, the ports kept for it when it is removed.
      await nodes.revokeNode(nodeId, admin);
      expect(await ports.findPortUse({ host: null, ports: [FROM] })).toMatchObject({ port: FROM, by: "cloudnet" });
      const { removeFromNetwork } = await import("@/lib/networks/cluster-remove");
      for (const id of [nodeId, remoteId].filter(Boolean)) {
        await removeFromNetwork(network.id, id, admin, { wait: false });
        await jobs.jobDone(network.id);
      }
      removeMachine(PANEL_HOSTS_REMOTE.name);
      remoteId = "";
      expect(await localNodes.localNode()).toBeNull();
      expect(await ports.findPortUse({ host: null, ports: [FROM] })).toBeNull();
      expect((await NetworkModel.findById(network.id).lean())?.localRoute).toBeUndefined();
      const told = await askPanelHost<{ routes: { name: string }[] }>(m, "routing-status");
      expect(told.routes).toEqual([]);
    }, 30 * MINUTE);

    onDebian("15b: again, on a machine with ufw on: one rule of the install's, and the router gets through with the player's address", async () => {
      on(
        "export DEBIAN_FRONTEND=noninteractive; apt-get install -y -qq ufw >/dev/null && ufw allow 22/tcp comment mine >/dev/null && ufw --force enable >/dev/null",
        "ufw",
      );
      const ufwRules = () => on("LC_ALL=C ufw show added").split("\n").filter((line) => line.startsWith("ufw "));
      const mine = ufwRules();
      expect(mine).toHaveLength(1);
      await installs();
      const added = ufwRules().filter((line) => !mine.includes(line));
      expect(added).toHaveLength(1);
      expect(added[0]).toContain(`in on ${ROUTER_BRIDGE} to ${bridge()} port ${PROXY_PORT}`);
      expect(added[0]).toContain("comment 'aethera-cloudnet'");
      walledOff();

      // In the proxy's place a program of CloudNet's user that writes down what it hears.
      on(
        [
          "cat > /tmp/hears.pl <<'PERL'",
          "use IO::Socket::INET; $| = 1;",
          "my $s = IO::Socket::INET->new(Listen => 5, LocalAddr => $ARGV[0], LocalPort => $ARGV[1], ReuseAddr => 1) or die $!;",
          'while (my $c = $s->accept) { sysread($c, my $b, 4096); print unpack("H*", $b), "\\n"; close $c }',
          "PERL",
          `chmod 0644 /tmp/hears.pl; runuser -u cloudnet -- perl /tmp/hears.pl ${bridge()} ${PROXY_PORT} > /tmp/heard 2>&1 &`,
        ].join("\n"),
        "a listener on the proxy's port",
      );
      await until("the listener", () => listening(PROXY_PORT).length > 0, 10_000);
      await localRoutes.setLocalRoute(network, admin, { name: "hub", proxyProtocol: true });
      await until("the route", async () => (await localRoutes.localRouteOf(network, false))?.route.live === true, 5 * MINUTE);
      const name = Buffer.from(`hub.${DOMAIN}`).toString("hex");
      const heard = () => on("cat /tmp/heard").trim().split("\n").filter(Boolean);
      await until("the handshake", () => {
        ping(`hub.${DOMAIN}`);
        return heard().some((bytes) => bytes.includes(name));
      }, MINUTE);
      // PROXY protocol, its second version: the signature, then node1's address.
      const address = NODE1.ip.split(".").map((part) => Number(part).toString(16).padStart(2, "0")).join("");
      const bytes = heard().find((one) => one.includes(name)) ?? "";
      expect(bytes.startsWith(`0d0a0d0a000d0a515549540a2111000c${address}`), bytes).toBe(true);
      ping(`other.${DOMAIN}`);
      expect(heard().some((one) => one.includes(Buffer.from(`other.${DOMAIN}`).toString("hex")))).toBe(false);

      const gone = await script("--role cloudnet --uninstall --purge --yes", 20 * MINUTE);
      expect(gone.status, gone.out).toBe(0);
      removed(false);
      expect(ufwRules()).toEqual(mine);
      expect(on("LC_ALL=C ufw status")).toContain("Status: active");
      await nodes.revokeNode(nodeId, admin);
      on("ufw --force disable >/dev/null");
    }, 60 * MINUTE);

    onDebian("16: beside a runner that has the machine's servers (AETHERA_LOCAL_HOST=off), both work", async () => {
      // As after a move of the panel onto a node: the runner was there first.
      on("docker rm -f aethera-app");
      const servers = await nodes.addNode("servers-here", await nodeMaker(admin));
      const runner = await execAsync(m.name, `${setup.installCommand(harness.panelUrl, servers.token)} --ca-cert ${CA_FILE} --yes`, {
        timeoutMs: 20 * MINUTE,
      });
      expect(runner.status, runner.out).toBe(0);
      await until("the servers node", async () => (await row(servers.nodeId))?.online === true, 2 * MINUTE);
      panelContainer(m, harness.panelUrl, ["AETHERA_LOCAL_HOST=off"]);
      process.env.AETHERA_LOCAL_HOST = "off";
      containersBefore = containers();
      try {
        await installs();
        expect((await localNodes.localNode())?.hosts).toEqual(["local", servers.nodeId]);
        walledOff();
        expect(await ports.findPortUse({ host: servers.nodeId, ports: [FROM] })).toMatchObject({ port: FROM, by: "cloudnet" });
        // There is no router of the panel's own here.
        expect(await refusal(localRoutes.setLocalRoute(network, admin, { name: lobby }))).toBe("LOCAL_HOST_OFF");
        const update = await script("--update");
        expect(update.status, update.out).toBe(0);
        expect((await row(servers.nodeId))?.online).toBe(true);
        expect((await row(nodeId))?.online).toBe(true);

        const gone = await script("--role cloudnet --uninstall --purge --yes", 20 * MINUTE);
        expect(gone.status, gone.out).toBe(0);
        removed(false);
        await until("the servers node still", () => presence.isOnline(servers.nodeId), MINUTE);
        await nodes.revokeNode(nodeId, admin);
      } finally {
        delete process.env.AETHERA_LOCAL_HOST;
      }
    }, 60 * MINUTE);
  });
});
