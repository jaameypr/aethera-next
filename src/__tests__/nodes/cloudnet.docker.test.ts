import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { sha256Hex } from "@/host/protocol/codec";
import { MANIFEST_NAME, SIGNATURE_NAME, cloudnetAsset, manifestText } from "@/host/protocol/release";
import type { CloudnetInstall } from "@/lib/nodes/install-script";
import {
  CA_FILE,
  DEBIAN_FULL_IMAGE,
  JAMMY_IMAGE,
  NODE1,
  PANEL_PORT,
  cloudnetRunnerBinary,
  exec,
  execAsync,
  machine,
  reachableListeners,
  removeMachine,
  up,
  version,
  type Harness,
  type Run,
  UBUNTU_IMAGE,
} from "./harness/harness";
import { TestPanel, installScriptWith, runnerRoutes, serveFiles } from "./harness/test-panel";
import { madeZip } from "../host/made-zip";
import { nodeMaker } from "./maker";
import type { ProjectLogAction } from "@/lib/db/models/project-log";

// The CloudNet install end to end, on a fresh Debian 12, Ubuntu 22.04 (the
// oldest the install takes: OpenSSL 3.0.2, systemd 249) and Ubuntu 24.04
// with systemd, against the test panel over https: the CloudNet runner of
// this checkout as a release builds it, published as a test release (a
// throwaway key signs its manifest), and the real CloudNet, Java and ufw.
// Rows 11a to 11d: the runner's update, its way back, a downgrade, and the
// update by hand, from three test releases the node finds by
// AETHERA_RELEASE_BASE, signed with the key the test's runners hold.
// Every "Done when" of the CloudNet node's install, in order, on one machine
// per distribution. Opt in: it downloads Java and CloudNet, and takes about
// half an hour.
//
// The test panel runs in this process: a command that needs the panel, or
// takes long, runs with execAsync, since exec (spawnSync) holds the panel
// until it ends.
//
//   NODES_TEST_CLOUDNET=1 npx vitest run src/__tests__/nodes/cloudnet.docker.test.ts
//
// With NODES_TEST_CLOUDNET_LOOP=<n> instead, it installs n times on one
// Debian 12 (step 7's REST user, again and again), and says per install
// how often a console line was typed again and what CloudNet answered.

const ENABLED = process.env.NODES_TEST_CLOUDNET === "1";
const LOOP = Number(process.env.NODES_TEST_CLOUDNET_LOOP ?? "0");
const MACHINES = [
  { name: "nodes-test-cn-debian", image: DEBIAN_FULL_IMAGE, ip: "172.31.250.26" },
  { name: "nodes-test-cn-jammy", image: JAMMY_IMAGE, ip: "172.31.250.28" },
  { name: "nodes-test-cn-ubuntu", image: UBUNTU_IMAGE, ip: "172.31.250.27" },
];
const LOOP_MACHINE = { name: "nodes-test-cn-loop", image: DEBIAN_FULL_IMAGE, ip: "172.31.250.29" };
const RELEASE_PATH = "/test/cloudnet/";
/** The releases a runner updates itself from: <path>v<version>/<asset>. */
const UPDATES_PATH = "/test/releases/";
/**
 * How long the panel takes at most to note a new runner: it asks one that was
 * away for less than a minute when its next turn comes, once a minute.
 */
const NOTED_MS = 75_000;
/** A runner that does not start. */
const DEAD_RUNNER = "#!/bin/sh\nexit 1\n";
const MINUTE = 60_000;

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let release: string;
let runnerVersion: string;
/** A test release: its version, its executable's SHA-256s, its folder on this machine. */
interface TestRelease {
  version: string;
  sha256: { amd64: string; arm64: string };
  dir: string;
}
/** What is installed, a newer runner that works, and a newer still that does not start. */
let first: TestRelease;
let next: TestRelease;
let dead: TestRelease;
let updates: typeof import("@/lib/nodes/node-update.service");
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
let cloudnet: typeof import("@/lib/nodes/cloudnet.service");
let presence: typeof import("@/lib/nodes/presence");
let sessions: typeof import("@/lib/nodes/sessions");
let outbox: typeof import("@/lib/nodes/outbox");
let limits: typeof import("@/lib/nodes/limits");
let identity: typeof import("@/lib/nodes/identity");
let InstallTokenModel: typeof import("@/lib/db/models/install-token").InstallTokenModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
const admin = new mongoose.Types.ObjectId().toString();

function ok(run: Run, what: string): string {
  if (run.status !== 0) throw new Error(`${what} failed (${run.status}): ${run.out}`);
  return run.out;
}

/** The command as the panel shows it, typed into a terminal, answering the questions it asks. */
function typed(container: string, command: string, answers: string, timeoutMs: number) {
  const quoted = command.replace(/'/g, "'\\''");
  return execAsync(container, `script -qec '${quoted}' /dev/null`, { input: answers, timeoutMs });
}

/** nmap's state of each port asked about, from node1; one it does not list is in its "Ignored State". */
async function scan(kind: "-sT" | "-sU", ip: string, ports: string, extra = ""): Promise<Map<number, string>> {
  const out = ok(await execAsync(NODE1.name, `nmap -Pn -n -T4 --max-retries 1 ${extra} ${kind} -p${ports} ${ip} -oG -`, { timeoutMs: 900_000 }), "nmap");
  const states = new Map<number, string>();
  for (const [, port, state] of out.matchAll(/(\d+)\/([a-z|]+)\/(?:tcp|udp)\//g)) states.set(Number(port), state);
  const ignored = /Ignored State: ([a-z|]+) \(\d+\)/.exec(out)?.[1] ?? "";
  const asked = ports === "-" ? [] : ports.split(",").map(Number);
  for (const port of asked) if (!states.has(port)) states.set(port, ignored);
  return states;
}

/** The audit's entries of `action`, their details. */
const audited = (action: ProjectLogAction) =>
  ProjectLogModel.find({ action })
    .sort({ _id: 1 })
    .lean()
    .then((logs) => logs.map((l) => l.details as Record<string, unknown>));

/** The error code of a refused promise. */
async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return String((err as { code?: string }).code);
  }
  throw new Error("Not refused");
}

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const row = async (nodeId: string) => (await nodes.listNodes()).find((n) => n.id === nodeId);

/** The test panel, its database and the CloudNet runner's test release; the harness up. */
function withPanel() {
  beforeAll(async () => {
    harness = up();
    ok(exec(NODE1.name, "apk add --no-cache nmap openssh-client >/dev/null", { timeoutMs: 300_000 }), "apk add nmap openssh-client");

    // The CloudNet runner of this checkout, as a test release: its manifest
    // signed with a throwaway key, served by the test panel.
    // The test's runners hold that key in place of the release's, so they
    // take updates it signed.
    runnerVersion = version();
    const keys = generateKeyPairSync("ed25519");
    const releaseKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
    release = mkdtempSync(path.join(os.tmpdir(), "aethera-cn-release-"));
    const publish = (v: string, binary: string | Buffer): TestRelease => {
      const dir = path.join(release, `v${v}`);
      mkdirSync(dir);
      const at = path.join(dir, cloudnetAsset("amd64"));
      if (typeof binary === "string") copyFileSync(binary, at);
      else writeFileSync(at, binary);
      const amd64 = createHash("sha256").update(readFileSync(at)).digest("hex");
      // No arm64 executable is built here: its SHA-256 is one no file has.
      const sha256 = { amd64, arm64: "0".repeat(64) };
      const manifest = manifestText(v, sha256);
      writeFileSync(path.join(dir, MANIFEST_NAME), manifest);
      writeFileSync(path.join(dir, SIGNATURE_NAME), sign(null, Buffer.from(manifest), keys.privateKey));
      return { version: v, sha256, dir };
    };
    // Newer than the checkout's: a pre-release of the patch after it (one of its own version would be older).
    const [, major, minor, patch] = /^(\d+)\.(\d+)\.(\d+)/.exec(runnerVersion)!;
    const after = `${major}.${minor}.${Number(patch) + 1}`;
    first = publish(runnerVersion, cloudnetRunnerBinary(runnerVersion, { releaseKeyPem }));
    next = publish(`${after}-test.2`, cloudnetRunnerBinary(`${after}-test.2`, { releaseKeyPem, name: "cloudnet-test-next" }));
    dead = publish(`${after}-test.3`, Buffer.from(DEAD_RUNNER));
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
    // Where the panel keeps an upload until it is whole (rows 18 and 19).
    process.env.AETHERA_DATA_DIR = path.join(release, "run");
    process.env.AETHERA_BACKUP_DIR = path.join(release, "backups");
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    pin(first);
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    cloudnet = await import("@/lib/nodes/cloudnet.service");
    updates = await import("@/lib/nodes/node-update.service");
    updates.watchRunnerUpdates();
    presence = await import("@/lib/nodes/presence");
    sessions = await import("@/lib/nodes/sessions");
    outbox = await import("@/lib/nodes/outbox");
    limits = await import("@/lib/nodes/limits");
    identity = await import("@/lib/nodes/identity");
    InstallTokenModel = (await import("@/lib/db/models/install-token")).InstallTokenModel;
    ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
    panel = new TestPanel({
      host: harness.listenHost,
      port: PANEL_PORT,
      cert: harness.cert,
      key: harness.key,
      routes: [
        ...installScriptWith(install),
        ...serveFiles(RELEASE_PATH, first.dir),
        ...[first, next, dead].flatMap((r) => serveFiles(`${UPDATES_PATH}v${r.version}/`, r.dir)),
        ...(await runnerRoutes()),
      ],
    });
    await panel.start();
  }, 30 * MINUTE);

  afterAll(async () => {
    await panel?.stop();
    (await import("@/lib/nodes/presence")).forgetAll();
    await mongoose.disconnect();
    await mongo?.stop();
    if (release) rmSync(release, { recursive: true, force: true });
  }, 2 * MINUTE);
}

/** The CloudNet runner the panel pins, as the build of a release sets it. */
function pin(r: TestRelease) {
  process.env.AETHERA_CLOUDNET_RUNNER = `${r.version} ${r.sha256.amd64} ${r.sha256.arm64}`;
}

/** A fresh VM with systemd and SSH, as a provider gives one. */
function freshVm(m: { name: string; image: string; ip: string }) {
  machine(m.name, m.image, m.ip, { systemd: true, packages: ["openssh-server", "iproute2", "procps"] });
  // The image's policy-rc.d kept apt from starting SSH: started as a boot starts it (ssh.socket on noble).
  ok(exec(m.name, "for unit in ssh.socket ssh.service; do if systemctl is-enabled --quiet $unit; then systemctl start $unit; fi; done"), "start SSH");
}

/** The REST user's password, as the runner keeps it; a shell line that sets $p to it. */
const READ_PASSWORD = `p=$(sed -n 's/.*"password":"\\([^"]*\\)".*/\\1/p' /var/lib/aethera-runner/cloudnet-rest.json)`;
/** A shell line: the auth with the runner's REST user, then GET /api/v3/node with its token; prints both codes. */
const REST_CHECK = [
  READ_PASSWORD,
  `a=$(printf 'user = "aethera:%s"\\n' "$p" | curl -s -o /tmp/auth.json -w '%{http_code}' -K - -X POST -H 'Content-Type: application/json' --data '{"scopes":[]}' http://127.0.0.1:2812/api/v3/auth)`,
  `t=$(sed -n 's/.*"accessToken":{[^}]*"token":"\\([^"]*\\)".*/\\1/p' /tmp/auth.json)`,
  `n=$(printf 'header = "Authorization: Bearer %s"\\n' "$t" | curl -s -o /dev/null -w '%{http_code}' -K - http://127.0.0.1:2812/api/v3/node)`,
  'echo "auth $a node $n"',
].join("\n");

/**
 * A shell script that prints how many lines of CloudNet's journal (since
 * `since`, date +%s, if given) hold the REST user's password, whole or in
 * part: the create line with any of it (JLine shows a line it is still
 * reading again when CloudNet logs meanwhile), or its first 12 characters.
 */
const echoed = (since = "") =>
  [
    READ_PASSWORD,
    'test -n "$p"',
    'h=$(printf %s "$p" | cut -c1-12)',
    `journalctl -a -u cloudnet --no-pager${since ? ` --since @${since}` : ""} | grep -cE "user create aethera [0-9a-f]|$h" || true`,
  ].join("\n");
const NOT_STARTED = "CloudNet did not say within a minute that its start is done";

/** CloudNet's journal lines since `since` (date +%s) about its REST user and its console, with their times. */
const restLines = (name: string, since: string) =>
  exec(name, `journalctl -a --no-pager -o short-precise -u cloudnet --since @${since} | grep -iE 'rest user|scope|unknown|command' || true`).out.trim();

/** What the install said at step 7: from CloudNet's first start to the firewall. */
const step7 = (out: string) => {
  const from = out.indexOf("CloudNet starts for the first time");
  const to = out.indexOf("Turning the firewall on");
  return from < 0 ? "" : out.slice(from, to < 0 ? undefined : to).trim();
};

describe.skipIf(!ENABLED)("the CloudNet install on Debian 12, Ubuntu 22.04 and Ubuntu 24.04", () => {
  withPanel();

  describe.each(MACHINES)("$name", (m) => {
    let nodeId = "";
    /** The token of row 4's install, used then. */
    let usedToken = "";
    let networkCount = 0;
    /** The network of the last node added: from row 4 on, the installed node's. */
    let networkKey = "";
    const command = (token: string, more = "") => `${setup.cloudnetInstallCommand(harness.panelUrl, token, 25565)} --ca-cert ${CA_FILE}${more}`;
    // Networks are made on their own, and a node joins one by its id (#57).
    const addCloudnetNode = async (name: string) => {
      const { createNetwork } = await import("@/lib/networks/network.service");
      const network = await createNetwork(`Network ${m.name} ${++networkCount}`, `n${networkCount}${m.name.slice(-6)}`, await nodeMaker(admin));
      networkKey = network.key;
      return nodes.addNode(name, await nodeMaker(admin), { role: "cloudnet", network: { id: network.id } });
    };
    /** Nothing of a CloudNet install is on the machine: no user, unit, folder or runner (the firewall comes at step 8). */
    function nothingInstalled() {
      expect(exec(m.name, "getent passwd aethera-runner || getent passwd cloudnet || getent group aethera-runner || getent group cloudnet").status).not.toBe(0);
      for (const at of [
        "/etc/systemd/system/cloudnet.service",
        "/etc/systemd/system/aethera-runner.service",
        "/etc/systemd/system/aethera-cloudnet-helper.socket",
        "/etc/systemd/system/aethera-cloudnet-helper@.service",
        "/usr/local/bin/aethera-runner",
        "/opt/cloudnet",
        "/etc/aethera-runner",
        "/var/lib/aethera-runner",
        "/var/lib/aethera",
      ]) {
        expect(exec(m.name, `test -e ${at} || test -L ${at}`).status, at).not.toBe(0);
      }
    }

    /** The SHA-256 of a file on the machine, "" when there is none. */
    const sha = (at: string) => exec(m.name, `sha256sum ${at} 2>/dev/null | cut -d' ' -f1`).out.trim();
    const BIN = "/usr/local/bin/aethera-runner";
    /** What systemd does when CloudNet's process ends, and when the machine has no memory left for one of its services. */
    const whenItEnds = () => ok(exec(m.name, "systemctl show cloudnet -p Restart -p OOMPolicy"), "show").trim().split("\n").sort();
    /** A port opens and closes: the runner, its helper and their socket work as before an update. */
    async function helperWorks() {
      await cloudnet.openNodePort(nodeId, { port: 25572, proto: "tcp" }, admin);
      expect(ok(exec(m.name, "ufw status"), "ufw status")).toContain("25572/tcp");
      await cloudnet.closeNodePort(nodeId, { port: 25572, proto: "tcp" }, admin);
    }

    afterAll(() => removeMachine(m.name), 2 * MINUTE);
    // A row that fails shows what the runner and CloudNet said.
    beforeEach(({ onTestFailed }) => {
      onTestFailed(() => {
        const journal = exec(m.name, "journalctl -a --no-pager -o short-precise -u aethera-runner -u cloudnet -u 'aethera-cloudnet-helper@*' -n 60 2>&1; systemctl --no-pager status aethera-runner cloudnet 2>&1 | head -n 20");
        console.log(`--- ${m.name}: the runner's and CloudNet's journal\n${journal.out}`);
      });
    });

    it("1: a fresh VM, with SSH", () => {
      freshVm(m);
      expect(exec(m.name, "ss -Hltn | grep -q ':22 '").status).toBe(0);
    }, 15 * MINUTE);

    it("2: a servers node's runner there: refused, nothing installed", async () => {
      ok(
        exec(m.name, "printf '#!/bin/sh\\necho \"aethera-runner ghcr.io/jaameypr/aethera-runner:x\"\\n' > /usr/local/bin/docker && chmod 0755 /usr/local/bin/docker"),
        "the docker stand-in",
      );
      const { token } = await addCloudnetNode(`refused-${m.name.slice(-6)}`);
      const run = await execAsync(m.name, `${command(token)} --accept-eula`, { timeoutMs: 5 * MINUTE });
      expect(run.out).toContain("This machine runs a servers node's runner. A CloudNet node needs a machine of its own.");
      expect(run.status).toBe(1);
      expect(exec(m.name, "test -e /etc/aethera-runner").status).not.toBe(0);
      ok(exec(m.name, "rm /usr/local/bin/docker"), "remove the stand-in");
    }, 10 * MINUTE);

    it("3: an expired token is refused and logged, and the install undone", async () => {
      const { token } = await addCloudnetNode(`expired-${m.name.slice(-6)}`);
      await InstallTokenModel.updateOne({ tokenHash: sha256Hex(token) }, { expiresAt: new Date(Date.now() - 1000) });
      const run = await execAsync(m.name, `${command(token)} --accept-eula`, { timeoutMs: 10 * MINUTE });
      expect(run.status).not.toBe(0);
      // The panel's answer to any refused enrollment (used, expired, role):
      // the reason is in its audit, not told to the machine.
      expect(run.out).toContain("Enrollment refused");
      expect(run.out).toContain("The install stopped at step 4 of 9.");
      expect((await audited("NODE_ENROLL_REFUSED")).map((d) => d.reason)).toContain("expired");
      nothingInstalled();
    }, 15 * MINUTE);

    it("4: one command, only the EULA's question, and the node is online", async () => {
      const added = await addCloudnetNode(`cn-${m.name.slice(-6)}`);
      nodeId = added.nodeId;
      usedToken = added.token;
      const since = ok(exec(m.name, "date +%s"), "date").trim();
      const run = await typed(m.name, command(added.token), "y\n", 20 * MINUTE);
      // One question: one line that ends in it (and the answer the terminal echoes).
      expect(run.out.match(/\[y\/N\]/g)?.length ?? 0).toBe(1);
      expect(run.out.split(/\r?\n/).filter((line) => /\[y\/N\] ?y?\r?$/.test(line))).toHaveLength(1);
      expect(run.out).toContain("Done: this node shows as online in the panel.");
      expect(run.status).toBe(0);
      // Each console line the install typed again, said; and what CloudNet answered.
      const retypes = run.out.split("typing it again").length - 1;
      console.log(`--- ${m.name}: lines typed again: ${retypes}\n${restLines(m.name, since)}${retypes ? `\n--- step 7 as the install said it:\n${step7(run.out)}` : ""}`);
      // The lines waited for CloudNet's start to be done, as its journal said it.
      expect(run.out).not.toContain(NOT_STARTED);
      await until("online", async () => (await row(nodeId))?.online === true, 2 * MINUTE);
      await until("CloudNet's version", async () => (await row(nodeId))?.cloudnetVersion === "4.0.0-RC17", 2 * MINUTE);
      const shown = await row(nodeId);
      expect(shown?.role).toBe("cloudnet");
      expect(shown?.runnerVersion).toBe(runnerVersion);
    }, 25 * MINUTE);

    it("5: the used token is refused, and logged", async () => {
      expect(await InstallTokenModel.findOne({ tokenHash: sha256Hex(usedToken), usedAt: { $exists: true } })).not.toBeNull();
      const reasons = async () => (await audited("NODE_ENROLL_REFUSED")).map((d) => d.reason);
      const before = (await reasons()).filter((r) => r === "used").length;
      const run = await execAsync(
        m.name,
        `install -d -m 0700 -o aethera-runner -g aethera-runner /tmp/x && AETHERA_INSTALL_TOKEN=${usedToken} AETHERA_RUNNER_STATE=/tmp/x NODE_EXTRA_CA_CERTS=${CA_FILE} runuser -u aethera-runner -w AETHERA_INSTALL_TOKEN,AETHERA_RUNNER_STATE,NODE_EXTRA_CA_CERTS -- aethera-runner enroll --panel ${harness.panelUrl}`,
      );
      expect(run.status, run.out).not.toBe(0);
      expect((await reasons()).filter((r) => r === "used").length, run.out).toBe(before + 1);
    }, 5 * MINUTE);

    it("6: from outside, only SSH and the proxy's port answer", async () => {
      const tcp = await scan("-sT", m.ip, "-", "--min-rate 2000");
      const answering = [...tcp].filter(([, state]) => state !== "filtered");
      expect(Object.fromEntries(answering)).toEqual({ 22: "open", 25565: "closed" });
      // UDP: ufw drops every port, so nmap hears nothing (open|filtered);
      // "closed" would mean ufw let it in and nothing listens.
      const udp = await scan("-sU", m.ip, "1410,2812,25565,51820");
      expect(Object.fromEntries(udp)).toEqual({ 1410: "open|filtered", 2812: "open|filtered", 25565: "open|filtered", 51820: "open|filtered" });
      const listening = ok(exec(m.name, "ss -Hltn"), "ss");
      for (const port of [1410, 2812]) {
        const at = listening.split("\n").filter((line) => new RegExp(`:${port}\\s`).test(line));
        expect(at.length, `${port}`).toBeGreaterThan(0);
        for (const line of at) expect(line, `${port}`).toMatch(/\s(127\.0\.0\.1|\[::ffff:127\.0\.0\.1\]):\d+\s/);
      }
      expect(reachableListeners(m.name).every((address) => address.endsWith(":22"))).toBe(true);
      // IPv6: the harness has no IPv6 network to scan over; what is live
      // over it is ufw's IPv6 chain, as over IPv4: SSH and the proxy alone,
      // and nothing else comes in.
      expect(exec(m.name, "test -d /proc/sys/net/ipv6").status).toBe(0);
      expect(ok(exec(m.name, "grep '^IPV6=' /etc/default/ufw"), "IPV6").trim()).toBe("IPV6=yes");
      const live6 = ok(exec(m.name, "ip6tables -S ufw6-user-input"), "ip6tables").split("\n").filter((line) => line.startsWith("-A "));
      expect(live6.sort()).toEqual([
        "-A ufw6-user-input -p tcp -m tcp --dport 22 -j ACCEPT",
        "-A ufw6-user-input -p tcp -m tcp --dport 25565 -j ACCEPT",
      ]);
      expect(ok(exec(m.name, "ip6tables -S INPUT"), "ip6tables INPUT")).toContain("-P INPUT DROP");
    }, 20 * MINUTE);

    it("6b: CloudNet took the unit's settings: a name for the proxy's address, the node itself on 127.0.0.1, a minute for each stop, 256 lines of each log", () => {
      const config = JSON.parse(ok(exec(m.name, "cat /opt/cloudnet/config.json"), "config.json"));
      expect(config).toMatchObject({
        hostAddress: "127.0.0.1",
        ipAliases: { public: "0.0.0.0" },
        processTerminationTimeoutSeconds: 60,
        maxServiceConsoleLogCacheSize: 255,
      });
      expect(ok(exec(m.name, "systemctl show cloudnet -p TimeoutStopUSec"), "show").trim()).toBe("TimeoutStopUSec=5min");
      expect(whenItEnds()).toEqual(["OOMPolicy=continue", "Restart=always"]);
    });

    it("7: the runner has its own user, no Docker, and its hardening", () => {
      expect(ok(exec(m.name, "id -nG aethera-runner"), "id").trim()).toBe("aethera-runner");
      const shown = ok(exec(m.name, "systemctl show aethera-runner -p User -p NoNewPrivileges -p CapabilityBoundingSet -p ProtectSystem"), "show");
      expect(Object.fromEntries(shown.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]))).toEqual({
        User: "aethera-runner",
        NoNewPrivileges: "yes",
        CapabilityBoundingSet: "",
        ProtectSystem: "strict",
      });
      expect(exec(m.name, "command -v docker").status).not.toBe(0);
    });

    it("7b: CloudNet's user reads none of the runner's state and cannot reach the helper; the REST password is in no log", () => {
      expect(exec(m.name, "runuser -u cloudnet -- cat /var/lib/aethera-runner/cloudnet-rest.json").status).not.toBe(0);
      // Its socket is root:aethera-runner 0660: CloudNet's user may not write
      // to it, and does not get to connect (curl: 7).
      expect(exec(m.name, "test -S /run/aethera-cloudnet-helper.sock").status).toBe(0);
      expect(exec(m.name, "runuser -u cloudnet -- test -w /run/aethera-cloudnet-helper.sock").status).not.toBe(0);
      const connect = exec(m.name, "runuser -u cloudnet -- curl -sS --max-time 5 --unix-socket /run/aethera-cloudnet-helper.sock http://helper/; echo \"exit $?\"");
      expect(connect.out).toMatch(/(^|\n)exit 7(\n|$)/);
      // The password CloudNet's console was given, whole or in part: in
      // neither its journal nor any file of its folder (logs, database, history).
      expect(exec(m.name, "test -d /opt/cloudnet/local/logs").status).toBe(0);
      expect(ok(exec(m.name, echoed()), "the password in the journal").trim()).toBe("0");
      // Its console's history is there, with the line after it: the create
      // was left out of it, not the history.
      const history = ok(exec(m.name, "cat /opt/cloudnet/local/.consolehistory"), "the console's history");
      expect(history).toContain("rest user aethera add scope global:admin");
      const files = ok(
        exec(m.name, [READ_PASSWORD, 'test -n "$p"', 'h=$(printf %s "$p" | cut -c1-12)', 'grep -rlaE "user create aethera|$h" /opt/cloudnet || true'].join("\n")),
        "the password in CloudNet's folder",
      );
      expect(files.trim()).toBe("");
    });

    it("8: the REST relay reaches the real CloudNet, and refuses a path it does not allow", async () => {
      const answer = await cloudnet.cloudnetRest(nodeId, { method: "GET", path: "/api/v3/node", query: {} });
      expect(answer.status).toBe(200);
      // CloudNet's answer comes back as it is: JSON, about the node.
      expect(answer.contentType).toMatch(/^application\/json/);
      // GET /api/v3/node of CloudNet 4.0.0-RC17: its version and a snapshot of the node.
      const node = JSON.parse(answer.body) as {
        version?: { major?: unknown; versionType?: unknown };
        nodeInfoSnapshot?: { node?: { uniqueId?: unknown } };
        lastNodeInfoSnapshot?: { node?: { uniqueId?: unknown } };
      } | null;
      expect(node !== null && typeof node === "object" && !Array.isArray(node), answer.body.slice(0, 400)).toBe(true);
      expect(node?.version, answer.body.slice(0, 400)).toMatchObject({ major: 4, versionType: "RC17" });
      expect(node?.nodeInfoSnapshot?.node?.uniqueId ?? node?.lastNodeInfoSnapshot?.node?.uniqueId, answer.body.slice(0, 400)).toMatch(/^Node-/);
      expect(await refusal(cloudnet.cloudnetRest(nodeId, { method: "GET", path: "/api/v3/user", query: {} }))).toBe("PATH_REFUSED");
    }, 2 * MINUTE);

    it("9: a port opens and closes; CloudNet's, SSH's and the proxy's are refused; each change in the audit", async () => {
      await cloudnet.openNodePort(nodeId, { port: 25570, proto: "tcp" }, admin);
      expect((await scan("-sT", m.ip, "25570")).get(25570)).toBe("closed");
      expect(await refusal(cloudnet.openNodePort(nodeId, { port: 2812, proto: "tcp" }, admin))).toBe("RESERVED_PORT");
      expect(await refusal(cloudnet.openNodePort(nodeId, { port: 22, proto: "tcp" }, admin))).toBe("RESERVED_PORT");
      expect(await refusal(cloudnet.closeNodePort(nodeId, { port: 25565, proto: "tcp" }, admin))).toBe("FIXED_PORT");
      await cloudnet.closeNodePort(nodeId, { port: 25570, proto: "tcp" }, admin);
      expect((await scan("-sT", m.ip, "25570")).get(25570)).toBe("filtered");
      // Each change: the entry that it was asked for, and its outcome (done:
      // no result). The panel's own refusals (reserved ports) send nothing
      // and write nothing; the node's (its fixed ports) are an order sent
      // and refused there, so asked for and refused.
      const ofNode = async (action: ProjectLogAction) =>
        (await audited(action)).filter((d) => d.nodeId === nodeId).map((d) => [d.port, "result" in d ? d.result : "done"]);
      expect(await ofNode("NODE_PORT_OPENED")).toEqual([
        [25570, "requested"],
        [25570, "done"],
      ]);
      expect(await ofNode("NODE_PORT_CLOSED")).toEqual([
        [25565, "requested"],
        [25565, "refused"],
        [25570, "requested"],
        [25570, "done"],
      ]);
    }, 10 * MINUTE);

    it("10: CloudNet restarts", async () => {
      const before = (await audited("CLOUDNET_RESTARTED")).filter((d) => d.nodeId === nodeId).length;
      const invocation = () => ok(exec(m.name, "systemctl show cloudnet -p InvocationID --value"), "InvocationID").trim();
      const was = invocation();
      expect(was).toMatch(/^[0-9a-f]{32}$/);
      await cloudnet.restartCloudnet(nodeId, admin);
      await new Promise((r) => setTimeout(r, 3000));
      await until(
        "2812 again",
        () => /\s(127\.0\.0\.1|\[::ffff:127\.0\.0\.1\]):2812\s/.test(exec(m.name, "ss -Hltn").out),
        3 * MINUTE,
      );
      expect((await audited("CLOUDNET_RESTARTED")).filter((d) => d.nodeId === nodeId).length).toBeGreaterThan(before);
      // A new run of the unit, not the old one still there.
      const now = invocation();
      expect(now).toMatch(/^[0-9a-f]{32}$/);
      expect(now).not.toBe(was);
    }, 5 * MINUTE);

    it("10b: CloudNet's own process is killed: its launcher says all went well, and it is started again", async () => {
      const pid = () => ok(exec(m.name, "systemctl show cloudnet -p MainPID --value"), "MainPID").trim();
      const was = pid();
      ok(exec(m.name, `kill -9 $(pgrep -P ${was} java)`), "the kill");
      await until("CloudNet again", () => exec(m.name, "systemctl is-active cloudnet").status === 0 && pid() !== was, 2 * MINUTE);
      await until("2812 again", () => /\s(127\.0\.0\.1|\[::ffff:127\.0\.0\.1\]):2812\s/.test(exec(m.name, "ss -Hltn").out), 3 * MINUTE);

      // Stopped by systemd it stays so, however long it is waited for.
      ok(exec(m.name, "systemctl stop cloudnet"), "the stop");
      await new Promise((r) => setTimeout(r, 20_000));
      expect(exec(m.name, "systemctl is-active cloudnet").out.trim()).toBe("inactive");
      ok(exec(m.name, "systemctl start cloudnet"), "the start");
      await until("2812 once more", () => /\s(127\.0\.0\.1|\[::ffff:127\.0\.0\.1\]):2812\s/.test(exec(m.name, "ss -Hltn").out), 3 * MINUTE);
    }, 12 * MINUTE);

    it("11: a stopped panel does not stop CloudNet, and the runner comes back", async () => {
      await panel.stop();
      // What a new panel process does not have: sessions, orders, presence, its cached key.
      sessions.resetSessions();
      outbox.dropAll();
      presence.forgetAll();
      limits.resetRateLimits();
      identity.forgetPanelIdentity();
      try {
        await new Promise((r) => setTimeout(r, 30_000));
        expect(ok(exec(m.name, "systemctl is-active cloudnet"), "is-active").trim()).toBe("active");
        const auth = exec(
          m.name,
          [
            "set -e",
            "f=/var/lib/aethera-runner/cloudnet-rest.json",
            `u=$(sed -n 's/.*"user":"\\([^"]*\\)".*/\\1/p' $f)`,
            `p=$(sed -n 's/.*"password":"\\([^"]*\\)".*/\\1/p' $f)`,
            `printf 'user = "%s:%s"\\n' "$u" "$p" | curl -s -o /dev/null -w '%{http_code}' -K - -X POST -H 'Content-Type: application/json' --data '{"scopes":[]}' http://127.0.0.1:2812/api/v3/auth`,
          ].join("\n"),
        );
        expect(auth.out.trim()).toBe("200");
      } finally {
        await panel.start();
      }
      await until("the runner back", () => presence.lastSeen(nodeId) !== null, 90_000);
      await until("online again", () => presence.isOnline(nodeId), 30_000);
      expect((await row(nodeId))?.online).toBe(true);
    }, 5 * MINUTE);

    it("11a: the panel updates the runner: the node is back as the new version within 2 minutes, the runner before kept", async () => {
      ok(
        exec(
          m.name,
          [
            "set -e",
            "mkdir -p /etc/systemd/system/aethera-runner.service.d",
            `printf '[Service]\nEnvironment=AETHERA_RELEASE_BASE=%s\n' '${harness.panelUrl}${UPDATES_PATH.replace(/\/$/, "")}' > /etc/systemd/system/aethera-runner.service.d/test-releases.conf`,
            "systemctl daemon-reload",
            "systemctl restart aethera-runner",
          ].join("\n"),
        ),
        "the test releases' address",
      );
      await new Promise((r) => setTimeout(r, 5000));
      await until("online", () => presence.isOnline(nodeId), MINUTE);
      const invocation = () => ok(exec(m.name, "systemctl show cloudnet -p InvocationID --value"), "InvocationID").trim();
      const cloudnetWas = invocation();
      pin(next);
      const started = Date.now();
      expect(await updates.startRunnerUpdate(nodeId, admin)).toEqual({ state: "updating" });
      await until("the new version", async () => (await row(nodeId))?.runnerVersion === next.version, 2 * MINUTE);
      console.log(`--- ${m.name}: updated in ${Math.round((Date.now() - started) / 1000)} s`);
      await until("the update's end", async () => !(await row(nodeId))?.update, NOTED_MS);
      expect(sha(BIN)).toBe(next.sha256.amd64);
      expect(sha(`${BIN}.old`)).toBe(first.sha256.amd64);
      expect(ok(exec(m.name, `stat -c '%U:%G %a' ${BIN}`), "stat").trim()).toBe("root:root 755");
      await until("the helper's result", () => exec(m.name, "grep -q '\"ok\":true' /var/lib/aethera/cloudnet-helper/last-update.json").status === 0, 30_000);
      expect(exec(m.name, `test -e ${BIN}.new || test -e /var/lib/aethera-runner/update || test -e /var/lib/aethera/cloudnet-helper/update.lock`).status).not.toBe(0);
      expect((await audited("NODE_UPDATED")).filter((d) => d.nodeId === nodeId)).toEqual([
        expect.objectContaining({ result: "updated", from: first.version, to: next.version }),
      ]);
      // CloudNet ran on.
      expect(invocation()).toBe(cloudnetWas);
      await until("online", () => presence.isOnline(nodeId), MINUTE);
      await helperWorks();
    }, 8 * MINUTE);

    it("11b: a new runner that does not start is taken out again: the node is back as it was within 3 minutes, and says why", async () => {
      pin(dead);
      const started = Date.now();
      await updates.startRunnerUpdate(nodeId, admin);
      await until("the failure", async () => (await row(nodeId))?.update?.state === "failed", 3 * MINUTE);
      console.log(`--- ${m.name}: taken back in ${Math.round((Date.now() - started) / 1000)} s`);
      const shown = await row(nodeId);
      expect(shown?.update?.error).toContain("The new runner had no session with the panel within 120 s");
      expect(shown?.runnerVersion).toBe(next.version);
      expect(sha(BIN)).toBe(next.sha256.amd64);
      expect(exec(m.name, `test -e ${BIN}.old || test -e ${BIN}.new`).status).not.toBe(0);
      expect((await audited("NODE_UPDATED")).filter((d) => d.nodeId === nodeId).at(-1)).toMatchObject({
        result: "failed",
        from: next.version,
        to: dead.version,
      });
      await until("online", () => presence.isOnline(nodeId), MINUTE);
      await helperWorks();
    }, 8 * MINUTE);

    it("11b, stopped: a helper that is stopped while it waits for the new runner goes back at once, and says so", async () => {
      pin(dead);
      await updates.startRunnerUpdate(nodeId, admin);
      await until("the new runner in place", () => sha(BIN) === dead.sha256.amd64, MINUTE);
      // As systemd stops it on a reboot: SIGTERM, and its stop timeout.
      ok(exec(m.name, "sleep 5; systemctl stop 'aethera-cloudnet-helper@*.service'"), "stop the helper");
      expect(sha(BIN)).toBe(next.sha256.amd64);
      expect(exec(m.name, `test -e ${BIN}.old || test -e /var/lib/aethera/cloudnet-helper/update.lock`).status).not.toBe(0);
      await until("the failure", async () => (await row(nodeId))?.update?.state === "failed", MINUTE);
      expect((await row(nodeId))?.update?.error).toContain("cut short before the new runner had a session");
      await until("online", () => presence.isOnline(nodeId), MINUTE);
      await helperWorks();
    }, 5 * MINUTE);

    it("11c: an older release is refused, by the runner and by the root helper, and so is a link the runner's user makes", async () => {
      const order = (r: TestRelease) =>
        refusal(outbox.sendOrder(nodeId, "cloudnet.update", { version: r.version, sha256: r.sha256 }, 2 * MINUTE));
      expect(await order(first)).toBe("UPDATE_REFUSED");
      // As the runner's user, past the runner: the helper itself is asked.
      const ask = (v: string) =>
        exec(
          m.name,
          `runuser -u aethera-runner -- perl -MIO::Socket::UNIX -e 'my $s = IO::Socket::UNIX->new(Peer => "/run/aethera-cloudnet-helper.sock") or die $!; print $s "{\\"verb\\":\\"update\\",\\"version\\":\\"${v}\\"}\\n"; $s->flush; print <$s>;'`,
        ).out.trim();
      const put = async (r: TestRelease, more: string) =>
        ok(
          await execAsync(
            m.name,
            [
              "set -e",
              "cat > /tmp/put.sh <<'EOF'",
              "set -e",
              "rm -rf /var/lib/aethera-runner/update && mkdir /var/lib/aethera-runner/update && cd /var/lib/aethera-runner/update",
              ...(
                [
                  [MANIFEST_NAME, "manifest"],
                  [SIGNATURE_NAME, "manifest.sig"],
                  [cloudnetAsset("amd64"), "aethera-runner"],
                ] as const
              ).map(([asset, name]) => `curl -fsS -o ${name} ${harness.panelUrl}${UPDATES_PATH}v${r.version}/${asset}`),
              more,
              "EOF",
              "runuser -u aethera-runner -- sh /tmp/put.sh",
            ].join("\n"),
          ),
          "a release in the runner's folder",
        );
      await put(first, "true");
      expect(JSON.parse(ask(first.version))).toMatchObject({ ok: false, code: "UPDATE_REFUSED", message: expect.stringContaining("is not newer") });
      for (const [more, text] of [
        ["mv aethera-runner ../x && ln -s ../x aethera-runner", "is a link"],
        ["mv manifest ../x && ln -s ../x manifest", "is a link"],
        ["cd .. && mv update x && ln -s x update", "is a link"],
        ["rm aethera-runner && mkfifo aethera-runner", "is not a plain file"],
        ["printf x >> aethera-runner", "SHA-256"],
      ]) {
        await put(dead, more);
        expect(JSON.parse(ask(dead.version)), more).toMatchObject({ ok: false, code: "UPDATE_REFUSED", message: expect.stringContaining(text) });
        ok(exec(m.name, "rm -rf /var/lib/aethera-runner/update /var/lib/aethera-runner/x"), "clean the folder");
      }
      // A helper opened before the runner is replaced (here by the same bytes
      // in a file of their own) takes no update any more, though this one is
      // newer than it.
      await put(dead, "true");
      const stale = exec(
        m.name,
        [
          // Before the helper's 5 s run: the copy of 120 MB takes seconds on a busy machine.
          `cp -p ${BIN} ${BIN}.x`,
          `runuser -u aethera-runner -- perl -MIO::Socket::UNIX -e 'my $s = IO::Socket::UNIX->new(Peer => "/run/aethera-cloudnet-helper.sock") or die $!; sleep 4; print $s "{\\"verb\\":\\"update\\",\\"version\\":\\"${dead.version}\\"}\\n"; $s->flush; print <$s>;' > /tmp/stale &`,
          "sleep 2",
          `mv -f ${BIN}.x ${BIN}`,
          "wait",
          "cat /tmp/stale",
        ].join("\n"),
      ).out.trim();
      expect(JSON.parse(stale)).toMatchObject({ ok: false, code: "UPDATE_REFUSED", message: expect.stringContaining("was replaced since this helper started") });
      ok(exec(m.name, "rm -rf /var/lib/aethera-runner/update"), "clean the folder");
      expect(sha(BIN)).toBe(next.sha256.amd64);
      expect(exec(m.name, `test -e ${BIN}.old || test -e ${BIN}.new`).status).not.toBe(0);
      expect(presence.isOnline(nodeId)).toBe(true);
    }, 8 * MINUTE);

    it("11d: the update by hand puts this panel's runner in place, an older one too, and gives a node from before them its unit's settings while CloudNet runs on", async () => {
      pin(first);
      const unit = "/etc/systemd/system/cloudnet.service";
      ok(exec(m.name, `sed -i '/^OOMPolicy=/d; /^StartLimitIntervalSec=/d; s/^Restart=always$/Restart=on-failure/' ${unit} && systemctl daemon-reload`), "the unit as it was");
      expect(whenItEnds()).not.toContain("Restart=always");
      const running = () => ok(exec(m.name, "systemctl show cloudnet -p InvocationID --value"), "InvocationID").trim();
      const was = running();
      const run = await execAsync(m.name, `curl -fsSL ${harness.panelUrl}/api/nodes/install.sh | sh -s -- --role cloudnet --update`, {
        timeoutMs: 5 * MINUTE,
      });
      expect(run.out).toContain(`Done: the runner is ${first.version}. The one before is kept as ${BIN}.old.`);
      expect(run.status).toBe(0);
      expect(sha(BIN)).toBe(first.sha256.amd64);
      expect(sha(`${BIN}.old`)).toBe(next.sha256.amd64);
      expect(whenItEnds()).toEqual(["OOMPolicy=continue", "Restart=always"]);
      expect(running()).toBe(was);
      await until("its version", async () => (await row(nodeId))?.runnerVersion === first.version, MINUTE);
      await until("online", () => presence.isOnline(nodeId), MINUTE);
      const last = async () => (await audited("NODE_UPDATED")).filter((d) => d.nodeId === nodeId).at(-1);
      await until("the update in the audit log", async () => (await last())?.byHand === true, NOTED_MS);
      expect(await last()).toMatchObject({ result: "updated", byHand: true, from: next.version, to: first.version });
      await helperWorks();
    }, 10 * MINUTE);

    it("12: the servers install is refused on a CloudNet node", async () => {
      const { token } = await nodes.addNode(`servers-${m.name.slice(-6)}`, await nodeMaker(admin));
      const run = await execAsync(m.name, `curl -fsSL ${harness.panelUrl}/api/nodes/install.sh | sh -s -- --token ${token} --ca-cert ${CA_FILE}`, {
        timeoutMs: 2 * MINUTE,
      });
      expect(run.out).toContain("This machine is a CloudNet node. A servers node needs a machine of its own.");
      expect(run.status).toBe(1);
    }, 5 * MINUTE);

    it("14: two helper requests at once, tcp and udp of one port, both go through, five times", async () => {
      // A second of its own: the journal is read from a whole second on, and row 11d asked the helper a moment ago.
      const since = ok(exec(m.name, "sleep 1; date +%s"), "date").trim();
      for (let round = 0; round < 5; round++) {
        await Promise.all([
          cloudnet.openNodePort(nodeId, { port: 25571, proto: "tcp" }, admin),
          cloudnet.openNodePort(nodeId, { port: 25571, proto: "udp" }, admin),
        ]);
        const status = ok(exec(m.name, "ufw status"), "ufw status");
        expect(status).toMatch(/\n25571\/tcp\s+ALLOW\s+Anywhere\s+# aethera-port\n/);
        expect(status).toMatch(/\n25571\/udp\s+ALLOW\s+Anywhere\s+# aethera-port\n/);
        await Promise.all([
          cloudnet.closeNodePort(nodeId, { port: 25571, proto: "tcp" }, admin),
          cloudnet.closeNodePort(nodeId, { port: 25571, proto: "udp" }, admin),
        ]);
        expect(ok(exec(m.name, "ufw status"), "ufw status")).not.toContain("25571");
      }
      // The helper's journal: each of the twenty requests done, none refused,
      // each in an instance of its own (Accept=yes: <n>-<pid>-<uid>), the
      // two of a round in two (MaxConnections=2 lets both in).
      const journal = () =>
        ok(exec(m.name, `journalctl -a --no-pager -o json -u 'aethera-cloudnet-helper@*' --since @${since}`), "journal")
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line) as { MESSAGE?: unknown; _SYSTEMD_UNIT?: string })
          .filter((e) => typeof e.MESSAGE === "string" && e.MESSAGE.startsWith("[aethera-helper] "))
          .map((e) => ({ line: (e.MESSAGE as string).trim(), unit: e._SYSTEMD_UNIT ?? "" }));
      // Its lines, as main.ts writes them: "[aethera-helper] openPort 25571/tcp: done".
      const count = (entries: { line: string }[], line: string) => entries.filter((e) => e.line === `[aethera-helper] ${line}`).length;
      await until("the helper's journal", () => count(journal(), "closePort 25571/udp: done") === 5, 30_000);
      const entries = journal();
      for (const line of ["openPort 25571/tcp: done", "openPort 25571/udp: done", "closePort 25571/tcp: done", "closePort 25571/udp: done"]) {
        expect(count(entries, line), line).toBe(5);
      }
      // Every line of the helper is one of these: nothing refused, nothing else.
      expect(entries.filter((e) => !/^\[aethera-helper\] (openPort|closePort) 25571\/(tcp|udp): done$/.test(e.line))).toEqual([]);
      const units = entries.map((e) => e.unit);
      expect(units.every((unit) => /^aethera-cloudnet-helper@\d+-\d+-\d+\.service$/.test(unit)), units.join(" ")).toBe(true);
      expect(new Set(units).size).toBe(20);
    }, 15 * MINUTE);

    // The node's console from the panel (#57): CloudNet's part is the same on
    // both distributions, so one is enough.
    const onDebian = it.runIf(m.name === "nodes-test-cn-debian");
    /** One command as the network's owner gives it on the console's page, past its route. */
    const typedInPanel = async (line: string) => {
      const { resolveNetworkAccess } = await import("@/lib/networks/network-access");
      const { runConsoleCommand } = await import("@/lib/networks/console.service");
      const access = await resolveNetworkAccess(networkKey, admin);
      if (!access) throw new Error(`The owner has no access to ${networkKey}`);
      return runConsoleCommand(access, admin, nodeId, line);
    };

    onDebian("15: a task made by single commands on the panel's console, and the node's live log", async () => {
      const commands = ["tasks create Lobby MINECRAFT_SERVER", "tasks task Lobby set maxHeapMemory 256", "tasks task Lobby"];
      const answers: string[][] = [];
      for (const line of commands) {
        const outcome = await typedInPanel(line);
        if (outcome.kind !== "lines") throw new Error(`${line}: ${JSON.stringify(outcome)}`);
        answers.push(outcome.lines);
      }
      expect(answers[1].join("\n")).toContain("256");
      expect(answers[2].join("\n")).toMatch(/Max heap memory: 256/);
      const task = JSON.parse(ok(exec(m.name, "cat /opt/cloudnet/local/tasks/Lobby.json"), "the task's file"));
      expect(task.processConfiguration.maxHeapMemorySize).toBe(256);
      // Each is in the network's log in full.
      const logged = (await audited("NETWORK_CONSOLE_COMMAND")).filter((d) => d.nodeId === nodeId);
      expect(logged.map((d) => [d.command, d.outcome])).toEqual(commands.map((line) => [line, "requested"]));

      const { subscribeConsole } = await import("@/lib/networks/console-feed");
      const events: import("@/lib/networks/console-feed").ConsoleFeedEvent[] = [];
      const stop = subscribeConsole(nodeId, (event) => events.push(event));
      try {
        await until("a snapshot of the console", () => events.length > 0, 5000);
      } finally {
        stop();
      }
      const [first] = events;
      if (first.type !== "snapshot") throw new Error(JSON.stringify(first));
      expect(first.lines.length).toBeGreaterThan(0);
      // Plain text: CloudNet's colours are gone, its time and level are not.
      expect(first.lines.join("")).not.toMatch(/\p{Cc}(?<!\t)/u);
      expect(first.lines.some((line) => /^\[\d\d\.\d\d \d\d:\d\d:\d\d\.\d{3}\] [A-Z]+\s*:/.test(line))).toBe(true);
    }, 2 * MINUTE);

    onDebian("16: a dialog command gives a hint, and the console goes on", async () => {
      const since = ok(exec(m.name, "date +%s"), "date").trim();
      expect(await typedInPanel("tasks setup")).toMatchObject({ kind: "hint", hint: { id: "tasks-setup" } });
      const asked = Date.now();
      const outcome = await typedInPanel("tasks list");
      expect(Date.now() - asked).toBeLessThan(5000);
      expect(outcome).toMatchObject({ kind: "lines", lines: expect.arrayContaining([expect.stringContaining("Lobby")]) });
      // No dialog started on the node's own console.
      expect(ok(exec(m.name, `journalctl -a --no-pager -o cat -u cloudnet --since @${since}`), "journal")).not.toMatch(/setup|please/i);
    }, 2 * MINUTE);

    onDebian("17: the runner itself refuses CloudNet's rest commands, whatever the panel sends", async () => {
      const since = ok(exec(m.name, "date +%s"), "date").trim();
      const { cloudnetIdentity } = await import("@/lib/networks/cloudnet-client");
      const { consoleCommandPath } = await import("@/host/protocol/cloudnet");
      const path = consoleCommandPath(await cloudnetIdentity(nodeId));
      // Past every check of the panel, as a panel taken over would send it. CloudNet itself takes the first two as `rest`, and the third from a proxy.
      for (const line of ["REST user aethera", "re\u017ft user aethera", "service Proxy-1 command cloudnet rest user aethera"]) {
        const sent = outbox.sendOrder(nodeId, "cloudnet.rest", { method: "POST", path, query: {}, body: { command: line } });
        expect(await refusal(sent), line).toBe("REFUSED");
      }
      const journal = () => ok(exec(m.name, `journalctl -a --no-pager -o cat -u aethera-runner --since @${since}`), "journal");
      await until("the refusals in the runner's journal", () => journal().split("Refused a REST call of the panel: ").length === 4, 15_000);
      expect(journal()).not.toContain("user aethera");
      expect((await cloudnet.cloudnetRest(nodeId, { method: "GET", path: "/api/v3/node", query: {} })).status).toBe(200);
    }, 2 * MINUTE);

    // Templates (#60), past their routes. CloudNet's part is the same on both distributions.
    const TEMPLATES = "/opt/cloudnet/local/templates";
    /** The template Lobby/<name> as the network's owner opens it. */
    const lobbyTemplate = async (name: string) => {
      const { resolveNetworkAccess } = await import("@/lib/networks/network-access");
      const { templatePlace } = await import("@/lib/networks/templates.service");
      const access = await resolveNetworkAccess(networkKey, admin);
      if (!access) throw new Error(`The owner has no access to ${networkKey}`);
      return templatePlace(access, nodeId, { storage: "local", prefix: "Lobby", name });
    };
    /** Uploads `bytes` to the template as the browser does, and waits for the job. */
    const uploaded = async (name: string, bytes: Buffer, purpose: "template-file" | "template-zip", body: { path?: string }) => {
      const { acceptTemplatePiece, finishTemplateUpload } = await import("@/lib/networks/template-uploads.service");
      const { AsyncJobModel } = await import("@/lib/db/models/async-job");
      const place = await lobbyTemplate(name);
      const id = randomUUID();
      await acceptTemplatePiece(place, admin, id, { offset: 0, size: bytes.byteLength, purpose, data: bytes });
      const { jobId } = await finishTemplateUpload(place, admin, id, body);
      const job = () => AsyncJobModel.findById(jobId).lean();
      await until("the upload's job", async () => (await job())?.status !== "running", 5 * MINUTE);
      return (await job()) as unknown as { status: string; error?: string; result?: Record<string, unknown> };
    };
    const whole = async (stream: ReadableStream<Uint8Array>) => Buffer.from(await new Response(stream as never).arrayBuffer());

    onDebian("18: a template's files: made, read, changed by two, large ones both ways, deleted", async () => {
      const t = await import("@/lib/networks/templates.service");
      const place = await lobbyTemplate("aethera");
      await t.makeTemplate(place, admin);
      expect(await refusal(t.makeTemplate(place, admin))).toBe("TEMPLATE_EXISTS");
      const { version: first } = await t.writeTemplateFile(place, admin, "config/a b \u00e4%#.yml", "a: 1", "none");
      expect((await t.readTemplateFile(place, "config/a b \u00e4%#.yml")).content).toBe("a: 1");
      await t.writeTemplateFile(place, admin, "config/a b \u00e4%#.yml", "a: 2", first);
      expect(await refusal(t.writeTemplateFile(place, admin, "config/a b \u00e4%#.yml", "a: 3", first))).toBe("FILE_CHANGED");
      await t.writeTemplateFile(place, admin, "empty.txt", "", "none");
      await t.makeFolder(place, admin, "worlds");
      expect(await refusal(t.makeFolder(place, admin, "worlds"))).toBe("FILE_EXISTS");

      // Over CloudNet's body limit of 5 MiB: in parts, and the same bytes on the node and back.
      const large = randomBytes(12 * 1024 * 1024 + 7);
      expect(await uploaded("aethera", large.subarray(0, 7 * 1024 * 1024), "template-file", { path: "plugins/large.jar" })).toMatchObject({ status: "done" });
      const hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
      const there = () => ok(exec(m.name, `sha256sum ${TEMPLATES}/Lobby/aethera/plugins/large.jar | cut -d' ' -f1`), "sha256sum").trim();
      expect(there()).toBe(hex(large.subarray(0, 7 * 1024 * 1024)));
      const back = await t.downloadTemplate(place, admin, "plugins/large.jar");
      expect(hex(await whole(back.stream))).toBe(there());

      const { entries, leftOut } = await t.listTemplateFiles(place);
      expect(leftOut).toBe(0);
      expect(entries.map((e) => [e.path, e.isDirectory])).toEqual([
        ["config", true],
        ["plugins", true],
        ["worlds", true],
        ["empty.txt", false],
      ]);
      expect(await t.emptyFolder(place, admin, "config")).toEqual({ files: 1 });
      // CloudNet keeps the folder.
      expect((await t.listTemplateFiles(place)).entries.find((e) => e.path === "config")?.children).toEqual([]);
      // Nothing of the transfers stays on the node.
      expect(ok(exec(m.name, "find /var/lib/aethera-runner/bulk -type f | wc -l"), "the runner's folder").trim()).toBe("0");
    }, 10 * MINUTE);

    onDebian("19: a template goes down as a zip and comes up again from it; a bad zip changes nothing", async () => {
      const t = await import("@/lib/networks/templates.service");
      const { openTemplateZip } = await import("@/host/local/template-zip");
      const from = await t.downloadTemplate(await lobbyTemplate("aethera"), admin, null);
      const bytes = await whole(from.stream);
      const at = path.join(release, "template.zip");
      writeFileSync(at, bytes);
      const zip = await openTemplateZip(at);
      const names = zip.files.map((f) => f.path).sort();
      zip.close();
      expect(names).toEqual(["empty.txt", "plugins/large.jar"]);

      const copy = await lobbyTemplate("copy");
      await t.makeTemplate(copy, admin);
      expect(await uploaded("copy", bytes, "template-zip", {})).toMatchObject({ status: "done", result: { files: 2 } });
      expect(ok(exec(m.name, `cd ${TEMPLATES}/Lobby && diff -r aethera copy | grep -v '^Only in aethera: ' || true`), "diff").trim()).toBe("");

      for (const entry of [{ name: "../../../../config.json", data: "x" }, { name: "plugins", data: "/opt/cloudnet", mode: 0o120777 }]) {
        const job = await uploaded("copy", madeZip([{ name: "first.txt", data: "x" }, entry]), "template-zip", {});
        expect(job).toMatchObject({ status: "error", result: { canRetry: false } });
      }
      expect(exec(m.name, `test -e ${TEMPLATES}/Lobby/copy/first.txt`).status).not.toBe(0);
      await t.removeTemplate(copy, admin);
      expect(exec(m.name, `test -e ${TEMPLATES}/Lobby/copy`).status).not.toBe(0);
    }, 10 * MINUTE);

    onDebian("20: the runner itself refuses a way out of a template, whatever the panel sends", async () => {
      const transfer = "t".repeat(22);
      const T = "/api/v3/template/local/Lobby/aethera";
      const send = (type: "cloudnet.rest" | "cloudnet.restDownload" | "cloudnet.restUpload", args: Record<string, unknown>) =>
        refusal(outbox.sendOrder(nodeId, type, args));
      ok(exec(m.name, "touch /opt/cloudnet/aethera-canary.txt && chown cloudnet: /opt/cloudnet/aethera-canary.txt"), "the canary");
      for (const out of ["../../../../aethera-canary.txt", "/opt/cloudnet/aethera-canary.txt", "a/../../../../../aethera-canary.txt", "..\\x", "a\u0000"]) {
        expect(await send("cloudnet.rest", { method: "DELETE", path: `${T}/file`, query: { path: out } }), out).toBe("REFUSED");
        expect(await send("cloudnet.restDownload", { path: `${T}/file/download`, query: { path: out }, transfer }), out).toBe("REFUSED");
        expect(await send("cloudnet.restUpload", { path: `${T}/file/create`, query: { path: out }, transfer, size: 0 }), out).toBe("REFUSED");
      }
      for (const up of ["/api/v3/template/local/%2E%2E/%2E%2E", "/api/v3/template/local/../..", `${T}/deploy`, `${T}/file/append`]) {
        expect(await send("cloudnet.restDownload", { path: up, query: {}, transfer }), up).toBe("PATH_REFUSED");
        expect(await send("cloudnet.rest", { method: "DELETE", path: up, query: {} }), up).toBe("PATH_REFUSED");
      }
      ok(exec(m.name, "test -f /opt/cloudnet/aethera-canary.txt && rm /opt/cloudnet/aethera-canary.txt"), "the canary is still there");
    }, 5 * MINUTE);

    onDebian("21: a file edited in a template is in the next rotating service made from it", async () => {
      const t = await import("@/lib/networks/templates.service");
      const place = await lobbyTemplate("default");
      // Answers at once, and downloads on: the jar is there when its size stands still.
      await typedInPanel("version installtemplate local:Lobby/default paper 1.21.8");
      const jar = () => exec(m.name, `stat -c %s ${TEMPLATES}/Lobby/default/paper.jar 2>/dev/null`).out.trim();
      let was = "";
      await until("the version in the template", async () => {
        const now = jar();
        const still = now !== "" && Number(now) > 1_000_000 && now === was;
        was = now;
        return still;
      }, 5 * MINUTE);
      await typedInPanel("tasks task Lobby set maxHeapMemory 512");

      const inService = () => exec(m.name, "cat /opt/cloudnet/temp/services/Lobby-*/aethera-test.txt 2>/dev/null").out.trim();
      let seen: string | undefined;
      for (const text of ["first", "second"]) {
        ({ version: seen } = await t.writeTemplateFile(place, admin, "aethera-test.txt", text, seen ?? "none"));
        await typedInPanel("create by Lobby 1 --start");
        await until(`"${text}" in the service`, () => inService() === text, 2 * MINUTE);
        // Rotating: its folder goes with it.
        await typedInPanel("service Lobby-1 stop");
        await until("the service's folder is gone", () => exec(m.name, "ls -d /opt/cloudnet/temp/services/Lobby-1_* 2>/dev/null").out.trim() === "", 3 * MINUTE);
      }
      const logged = (await audited("NETWORK_TEMPLATE_FILE_WRITTEN")).filter((d) => d.nodeId === nodeId && d.path === "aethera-test.txt");
      expect(logged.map((d) => [d.template, d.size, d.result])).toEqual([
        ["local/Lobby/default", 5, undefined],
        ["local/Lobby/default", 6, undefined],
      ]);
    }, 20 * MINUTE);

    // Downloads Velocity and Paper and runs both, so on one machine only.
    it.skipIf(m !== MACHINES[0])("12b: the first steps, as the panel shows them: a proxy players reach, and a lobby nobody else does", async () => {
      const { cloudnetCommand } = await import("@/lib/networks/cloudnet-client");
      const { FIRST_STEPS } = await import("@/lib/networks/first-steps");
      // A new node has neither: the rows before made a Lobby of their own (15, 18 to 21).
      await cloudnetCommand(nodeId, "tasks delete Lobby");
      await until("the Lobby of the rows before is gone", () => exec(m.name, "test -e /opt/cloudnet/local/tasks/Lobby.json").status !== 0, MINUTE);
      ok(exec(m.name, "rm -rf /opt/cloudnet/local/templates/Lobby /opt/cloudnet/local/templates/Proxy"), "the templates of the rows before");
      for (const { command: line } of FIRST_STEPS.flatMap((part) => [...part.steps])) {
        const answer = await cloudnetCommand(nodeId, line);
        // A version's download says nothing to a command from outside; every other one says what it did.
        expect(answer.join("\n"), line).toMatch(line.startsWith("version ") ? /^$/ : /successfully created|was changed to/);
      }
      expect(ok(exec(m.name, "cat /opt/cloudnet/local/templates/Lobby/default/spigot.yml"), "spigot.yml")).toMatch(/^\s*bungeecord: true$/m);
      const listening = (port: number) =>
        exec(m.name, `ss -Hltn 'sport = :${port}'`).out.trim().split("\n").filter(Boolean).map((one) => one.split(/\s+/)[3]);
      await until("the proxy and the lobby", () => listening(25565).length > 0 && listening(44955).length > 0, 10 * MINUTE);
      expect(listening(25565)).toEqual(["*:25565"]);
      expect(listening(44955)).toEqual(["[::ffff:127.0.0.1]:44955"]);
      expect(Object.fromEntries(await scan("-sT", m.ip, "25565,44955"))).toEqual({ 25565: "open", 44955: "filtered" });
    }, 15 * MINUTE);

    it("13: a revoked node cannot come back", async () => {
      await nodes.revokeNode(nodeId, admin);
      const journal = (since: string) => ok(exec(m.name, `journalctl -a --no-pager -o cat -u aethera-runner --since ${since}`), "journal");
      await until("the runner's word on it", () => journal("'-1 min'").includes("The panel revoked this node"), MINUTE);
      const since = ok(exec(m.name, "sleep 2; date +%s"), "date").trim();
      ok(exec(m.name, "systemctl restart aethera-runner"), "restart the runner");
      await new Promise((r) => setTimeout(r, 30_000));
      expect((await row(nodeId))?.online).toBe(false);
      // The restarted one asks once. It stays, or systemd would start it anew every 5 s, to ask again.
      const said = journal(`@${since}`);
      expect(said.match(/\(cloudnet\) starting\./g)).toHaveLength(1);
      expect(said.match(/The panel revoked this node/g)).toHaveLength(1);
      expect(ok(exec(m.name, "systemctl is-active aethera-runner"), "the runner").trim()).toBe("active");
    }, 5 * MINUTE);
  });
});

// I1 of PR C's review: step 7's REST user, installed again and again on one
// Debian 12. Between two installs the machine is put back as the undo
// leaves it (Java stays; CloudNet's folder and its first start do not).
describe.skipIf(LOOP < 1)(`the CloudNet install, ${LOOP} times on one Debian 12`, () => {
  withPanel();
  const m = LOOP_MACHINE;
  afterAll(() => removeMachine(m.name), 2 * MINUTE);

  /** What an undo leaves: no unit, runner, folder, user; ufw off with its package's files. */
  const RESET = [
    "systemctl disable --now aethera-runner.service cloudnet.service aethera-cloudnet-helper.socket >/dev/null 2>&1",
    "systemctl stop 'aethera-cloudnet-helper@*.service' >/dev/null 2>&1",
    "rm -f /etc/systemd/system/aethera-runner.service /etc/systemd/system/cloudnet.service /etc/systemd/system/aethera-cloudnet-helper.socket '/etc/systemd/system/aethera-cloudnet-helper@.service'",
    "systemctl daemon-reload",
    "ufw --force reset >/dev/null",
    "rm -f /etc/ufw/*.rules.20*",
    "rm -f /usr/local/bin/aethera-runner",
    "rm -rf /etc/aethera-runner /var/lib/aethera-runner /var/lib/aethera /opt/cloudnet",
    "userdel aethera-runner; userdel cloudnet",
    "true",
  ].join("\n");

  it("1: a fresh VM, with SSH", () => {
    freshVm(m);
  }, 15 * MINUTE);

  for (let round = 1; round <= LOOP; round++) {
    it(`install ${round} of ${LOOP}`, async () => {
      const since = ok(exec(m.name, "date +%s"), "date").trim();
      const { createNetwork } = await import("@/lib/networks/network.service");
      const network = await createNetwork(`Loop ${round}`, `loop${round}`, await nodeMaker(admin));
      const { token } = await nodes.addNode(`loop-${round}`, await nodeMaker(admin), { role: "cloudnet", network: { id: network.id } });
      const started = Date.now();
      const run = await execAsync(m.name, `${setup.cloudnetInstallCommand(harness.panelUrl, token, 25565)} --ca-cert ${CA_FILE} --accept-eula`, {
        timeoutMs: 20 * MINUTE,
      });
      const seconds = Math.round((Date.now() - started) / 1000);
      const retypes = run.out.split("typing it again").length - 1;
      console.log(
        `[loop] install ${round}: exit ${run.status}, ${seconds} s, lines typed again: ${retypes}\n${restLines(m.name, since)}${retypes ? `\n[loop] step 7 as the install said it:\n${step7(run.out)}` : ""}`,
      );
      if (run.status !== 0) console.log(`[loop] install ${round} output:\n${run.out}`);
      // The password in none of this install's journal; its lines waited for CloudNet's start.
      const echoes = run.status === 0 ? ok(exec(m.name, echoed(since)), "the password in the journal").trim() : "0";
      console.log(`[loop] install ${round}: journal lines with the password: ${echoes}`);
      if (run.status === 0 && round === 1) {
        // A scope, and the user, typed a second time on a working node: what CloudNet says, and the REST API still lets the user in.
        const before = ok(exec(m.name, "date +%s"), "date").trim();
        ok(exec(m.name, "printf 'rest user aethera add scope global:admin\\n' | runuser -u cloudnet -- timeout 10 sh -c 'cat >> /run/cloudnet/console'"), "the scope again");
        await new Promise((r) => setTimeout(r, 3000));
        ok(exec(m.name, [READ_PASSWORD, "printf ' rest user create aethera %s\\n' \"$p\" | runuser -u cloudnet -- timeout 10 sh -c 'cat >> /run/cloudnet/console'"].join("\n")), "the user again");
        await new Promise((r) => setTimeout(r, 3000));
        const rest = ok(exec(m.name, REST_CHECK), "the REST API");
        console.log(`[loop] typed again on a working node:\n${restLines(m.name, before)}\n${rest.trim()}`);
        expect(rest.trim()).toBe("auth 200 node 200");
      }
      ok(exec(m.name, RESET), "reset");
      expect(run.status, run.out).toBe(0);
      expect(echoes).toBe("0");
      expect(run.out).not.toContain(NOT_STARTED);
    }, 25 * MINUTE);
  }
});
