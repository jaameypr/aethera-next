import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { sha256Hex } from "@/host/protocol/codec";
import { MANIFEST_NAME, SIGNATURE_NAME, cloudnetAsset, manifestText } from "@/host/protocol/release";
import type { CloudnetInstall } from "@/lib/nodes/install-script";
import {
  CA_FILE,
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
} from "./harness/harness";
import { TestPanel, installScriptWith, runnerRoutes, serveFiles } from "./harness/test-panel";
import { nodeMaker } from "./maker";

// The CloudNet install end to end, on a fresh Debian 12 and Ubuntu 24.04
// with systemd, against the test panel over https: the CloudNet runner of
// this checkout as a release builds it, published as a test release (a
// throwaway key signs its manifest), and the real CloudNet, Java and ufw.
// Every "Done when" of the CloudNet node's install, in order, on one machine
// per distribution. Opt in: it downloads Java and CloudNet, and takes about
// half an hour.
//
// The test panel runs in this process: a command that needs the panel, or
// takes long, runs with execAsync, since exec (spawnSync) holds the panel
// until it ends.
//
//   NODES_TEST_CLOUDNET=1 npx vitest run src/__tests__/nodes/cloudnet.docker.test.ts

const ENABLED = process.env.NODES_TEST_CLOUDNET === "1";
const MACHINES = [
  { name: "nodes-test-cn-debian", image: "debian:12", ip: "172.31.250.26" },
  { name: "nodes-test-cn-ubuntu", image: "ubuntu:24.04", ip: "172.31.250.27" },
];
const RELEASE_PATH = "/test/cloudnet/";
const MINUTE = 60_000;

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let release: string;
let runnerVersion: string;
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
const audited = (action: string) =>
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

describe.skipIf(!ENABLED)("the CloudNet install on Debian 12 and Ubuntu 24.04", () => {
  beforeAll(async () => {
    harness = up();
    ok(exec(NODE1.name, "apk add --no-cache nmap openssh-client >/dev/null", { timeoutMs: 300_000 }), "apk add nmap openssh-client");

    // The CloudNet runner of this checkout, as a test release: its manifest
    // signed with a throwaway key, served by the test panel.
    runnerVersion = version();
    const binary = cloudnetRunnerBinary(runnerVersion);
    release = mkdtempSync(path.join(os.tmpdir(), "aethera-cn-release-"));
    copyFileSync(binary, path.join(release, cloudnetAsset("amd64")));
    const amd64 = createHash("sha256").update(readFileSync(binary)).digest("hex");
    // No arm64 executable is built here: its SHA-256 is one no file has.
    const arm64 = "0".repeat(64);
    const manifest = manifestText(runnerVersion, { amd64, arm64 });
    const keys = generateKeyPairSync("ed25519");
    writeFileSync(path.join(release, MANIFEST_NAME), manifest);
    writeFileSync(path.join(release, SIGNATURE_NAME), sign(null, Buffer.from(manifest), keys.privateKey));
    const install: CloudnetInstall = {
      version: runnerVersion,
      sha256: { amd64, arm64 },
      base: `${harness.panelUrl}${RELEASE_PATH.replace(/\/$/, "")}`,
      releaseKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    };

    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.APP_PUBLIC_URL = harness.panelUrl;
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    process.env.AETHERA_CLOUDNET_RUNNER = `${runnerVersion} ${amd64} ${arm64}`;
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    cloudnet = await import("@/lib/nodes/cloudnet.service");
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
      routes: [...installScriptWith(install), ...serveFiles(RELEASE_PATH, release), ...(await runnerRoutes())],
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
      const network = await createNetwork(`Network ${m.name} ${++networkCount}`, `n${networkCount}${m.name.slice(-6)}`, admin);
      networkKey = network.key;
      return nodes.addNode(name, await nodeMaker(admin), { role: "cloudnet", network: { id: network.id } });
    };
    /** Nothing of a CloudNet install is on the machine: no user, unit, folder or rule. */
    function nothingInstalled() {
      expect(exec(m.name, "getent passwd aethera-runner || getent passwd cloudnet").status).not.toBe(0);
      expect(exec(m.name, "ls /etc/systemd/system/cloudnet.service /etc/systemd/system/aethera-runner.service /opt/cloudnet /etc/aethera-runner").status).not.toBe(0);
      expect(exec(m.name, "ufw status 2>/dev/null || echo 'Status: inactive'").out).toContain("Status: inactive");
    }

    afterAll(() => removeMachine(m.name), 2 * MINUTE);
    // A row that fails shows what the runner and CloudNet said.
    beforeEach(({ onTestFailed }) => {
      onTestFailed(() => {
        const journal = exec(m.name, "journalctl -a --no-pager -o short-precise -u aethera-runner -u cloudnet -n 60 2>&1; systemctl --no-pager status aethera-runner cloudnet 2>&1 | head -n 20");
        console.log(`--- ${m.name}: the runner's and CloudNet's journal\n${journal.out}`);
      });
    });

    it("1: a fresh VM, with SSH", () => {
      machine(m.name, m.image, m.ip, { systemd: true, packages: ["openssh-server", "iproute2", "procps"] });
      // The image's policy-rc.d kept apt from starting SSH: started as a boot starts it (ssh.socket on noble).
      ok(exec(m.name, "for unit in ssh.socket ssh.service; do if systemctl is-enabled --quiet $unit; then systemctl start $unit; fi; done"), "start SSH");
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
      expect(run.out).toContain("Enrollment refused");
      expect(run.out).toContain("The install stopped at step 4 of 9.");
      expect((await audited("NODE_ENROLL_REFUSED")).map((d) => d.reason)).toContain("expired");
      nothingInstalled();
    }, 15 * MINUTE);

    it("4: one command, only the EULA's question, and the node is online", async () => {
      const added = await addCloudnetNode(`cn-${m.name.slice(-6)}`);
      nodeId = added.nodeId;
      usedToken = added.token;
      const run = await typed(m.name, command(added.token), "y\n", 20 * MINUTE);
      expect(run.out.match(/\[y\/N\]/g)?.length ?? 0).toBe(1);
      expect(run.out).toContain("Done: this node shows as online in the panel.");
      expect(run.status).toBe(0);
      await until("online", async () => (await row(nodeId))?.online === true, 2 * MINUTE);
      const shown = await row(nodeId);
      expect(shown?.role).toBe("cloudnet");
      await until("CloudNet's version", async () => (await row(nodeId))?.cloudnetVersion === "4.0.0-RC17", 2 * MINUTE);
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
      const udp = await scan("-sU", m.ip, "1410,2812,25565,51820");
      expect([...udp].filter(([, state]) => state === "open")).toEqual([]);
      const listening = ok(exec(m.name, "ss -Hltn"), "ss");
      for (const port of [1410, 2812]) {
        const at = listening.split("\n").filter((line) => new RegExp(`:${port}\\s`).test(line));
        expect(at.length, `${port}`).toBeGreaterThan(0);
        for (const line of at) expect(line, `${port}`).toMatch(/\s(127\.0\.0\.1|\[::ffff:127\.0\.0\.1\]):\d+\s/);
      }
      expect(reachableListeners(m.name).every((address) => address.endsWith(":22"))).toBe(true);
    }, 20 * MINUTE);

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

    it("8: the REST relay reaches the real CloudNet, and refuses a path it does not allow", async () => {
      const answer = await cloudnet.cloudnetRest(nodeId, { method: "GET", path: "/api/v3/node", query: {} });
      expect(answer.status).toBe(200);
      // CloudNet's answer comes back as it is: JSON, about the node.
      expect(answer.contentType).toMatch(/^application\/json/);
      expect(typeof JSON.parse(answer.body)).toBe("object");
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
      // Each change: the entry that it was asked for, and its outcome.
      const of25570 = (entries: Record<string, unknown>[]) => entries.filter((d) => d.nodeId === nodeId && d.port === 25570);
      const opened = of25570(await audited("NODE_PORT_OPENED"));
      const closed = of25570(await audited("NODE_PORT_CLOSED"));
      expect(opened.map((d) => d.result ?? "done")).toEqual(["requested", "done"]);
      expect(closed.map((d) => d.result ?? "done")).toEqual(["requested", "done"]);
    }, 10 * MINUTE);

    it("10: CloudNet restarts", async () => {
      const before = (await audited("CLOUDNET_RESTARTED")).filter((d) => d.nodeId === nodeId).length;
      await cloudnet.restartCloudnet(nodeId, admin);
      await new Promise((r) => setTimeout(r, 3000));
      await until(
        "2812 again",
        () => /\s(127\.0\.0\.1|\[::ffff:127\.0\.0\.1\]):2812\s/.test(exec(m.name, "ss -Hltn").out),
        3 * MINUTE,
      );
      expect((await audited("CLOUDNET_RESTARTED")).filter((d) => d.nodeId === nodeId).length).toBeGreaterThan(before);
    }, 5 * MINUTE);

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

    it("12: the servers install is refused on a CloudNet node", async () => {
      const { token } = await nodes.addNode(`servers-${m.name.slice(-6)}`, await nodeMaker(admin));
      const run = await execAsync(m.name, `curl -fsSL ${harness.panelUrl}/api/nodes/install.sh | sh -s -- --token ${token} --ca-cert ${CA_FILE}`, {
        timeoutMs: 2 * MINUTE,
      });
      expect(run.out).toContain("This machine is a CloudNet node. A servers node needs a machine of its own.");
      expect(run.status).toBe(1);
    }, 5 * MINUTE);

    it("14: two helper requests at once, tcp and udp of one port, both go through, five times", async () => {
      const since = ok(exec(m.name, "date +%s"), "date").trim();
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
      // The helper's journal: each of the twenty requests done, none refused.
      const journal = () => ok(exec(m.name, `journalctl -a --no-pager -o cat -u 'aethera-cloudnet-helper@*' --since @${since}`), "journal");
      // Its lines, as main.ts writes them: "[aethera-helper] openPort 25571/tcp: done".
      const count = (text: string, line: string) => text.split("\n").filter((l) => l.trim() === `[aethera-helper] ${line}`).length;
      await until("the helper's journal", () => count(journal(), "closePort 25571/udp: done") === 5, 30_000);
      const lines = journal();
      for (const line of ["openPort 25571/tcp: done", "openPort 25571/udp: done", "closePort 25571/tcp: done", "closePort 25571/udp: done"]) {
        expect(count(lines, line), line).toBe(5);
      }
      expect(lines).not.toMatch(/25571\/(tcp|udp): (?!done)/);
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

    it("13: a revoked node cannot come back", async () => {
      await nodes.revokeNode(nodeId, admin);
      ok(exec(m.name, "systemctl restart aethera-runner"), "restart the runner");
      await new Promise((r) => setTimeout(r, 30_000));
      expect((await row(nodeId))?.online).toBe(false);
      expect(ok(exec(m.name, "journalctl -a --no-pager -o cat -u aethera-runner --since '-1 min'"), "journal")).toMatch(/revoked|refused|not enrolled|401|403/i);
    }, 5 * MINUTE);
  });
});
