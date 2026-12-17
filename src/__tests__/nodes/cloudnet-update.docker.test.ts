import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { CLOUDNET_CURRENT, placedFiles, placedName } from "@/host/protocol/cloudnet-releases";
import { MANIFEST_NAME, SIGNATURE_NAME, cloudnetAsset, manifestText } from "@/host/protocol/release";
import { installScript } from "@/lib/nodes/install-script";
import { CA_FILE, DEBIAN_FULL_IMAGE, JAMMY_IMAGE, NODE1, PANEL_PORT, UBUNTU_IMAGE, cloudnetRunnerBinary, exec, execAsync, machine, removeMachine, up, version, type Harness, type Run } from "./harness/harness";
import { TestPanel, installScriptWith, runnerRoutes, serveFiles } from "./harness/test-panel";
import { nodeMaker } from "./maker";

// CloudNet's own update and the uninstall of a CloudNet node (#65), on fresh
// Debian 12, Ubuntu 22.04 and Ubuntu 24.04 with systemd, against the test
// panel, the real CloudNet, Java and ufw. The rows are written; they ran
// nowhere yet.
//
// The node is installed with the CloudNet before the panel's: the panel's
// own install script, with that version's address and SHA-256s in place of
// its pin. Then the panel updates it: once with a new CloudNet that cannot
// start (the node goes back), once for real. Then it is uninstalled, its
// data kept and later deleted, and on Debian once more from an install that
// was cut short. Opt in: it downloads Java and both CloudNets and takes
// about an hour.
//
//   NODES_TEST_CLOUDNET_UPDATE=1 npx vitest run src/__tests__/nodes/cloudnet-update.docker.test.ts

// The panel says this checkout's version, as its build does: one that knows
// none takes no CloudNet runner for its own, and updates no CloudNet there.
await vi.hoisted(async () => {
  const { readFileSync } = await import("node:fs");
  process.env.NEXT_PUBLIC_APP_VERSION = (JSON.parse(readFileSync("package.json", "utf-8")) as { version: string }).version;
});

const ENABLED = process.env.NODES_TEST_CLOUDNET_UPDATE === "1";
const MACHINES = [
  { name: "nodes-test-cnu-debian", image: DEBIAN_FULL_IMAGE, ip: "172.31.250.36" },
  { name: "nodes-test-cnu-jammy", image: JAMMY_IMAGE, ip: "172.31.250.38" },
  { name: "nodes-test-cnu-noble", image: UBUNTU_IMAGE, ip: "172.31.250.37" },
];
/** Where the runner puts CloudNet's files for the helper. */
const DOWNLOADS = "/var/lib/aethera-runner/cloudnet";
const RELEASE_PATH = "/test/cloudnet/";
const MINUTE = 60_000;
const NEW = CLOUDNET_CURRENT.version;

/** The CloudNet before: the SHA-256s of its release's files, by the names the pinned ones have. */
const OLD = "4.0.0-RC16";
const OLD_SHA256: Record<string, string> = {
  "CloudNet.zip": "346792cdccf1f2428a19af6a5ad8b201252135c50ddbebecf826760f100ce21e",
  [`node-impl-${NEW}-all.jar`]: "6f83ed9eeb838da48d68cc154645b503018203567b4c790d655bd143a42f28e2",
  [`bridge-impl-${NEW}-all.jar`]: "1c8990002e4f683c8ed37d91fe0873a6bf20d521e5e65355df2723a108afbc5d",
};
/** What lies on the node: the file, and its SHA-256 in the old and the new CloudNet. */
const PLACED = {
  "launcher.jar": ["38baaa9fab75029c72a6414bb7662952df8da843088b32d8829fccc067b97545", "42cb66038056309d20d1be4b84e442b3e686d7ada726fced1de63f23341c1439"],
  "cloudnet.jar": [OLD_SHA256[`node-impl-${NEW}-all.jar`], newSha(`node-impl-${NEW}-all.jar`)],
  "modules/CloudNet-Bridge.jar": [OLD_SHA256[`bridge-impl-${NEW}-all.jar`], newSha(`bridge-impl-${NEW}-all.jar`)],
} as const;

function newSha(name: string): string {
  return CLOUDNET_CURRENT.files.find((f) => f.name === name)?.sha256 ?? "";
}

/** The install script with the CloudNet before in place of the pinned one. */
function withOldCloudnet(script: string): string {
  let old = script;
  for (const [name, sha256] of Object.entries(OLD_SHA256)) {
    if (!newSha(name) || !old.includes(newSha(name))) throw new Error(`The install script pins no ${name}`);
    old = old.replaceAll(newSha(name), sha256);
  }
  return old.replaceAll(NEW, OLD);
}

/** Everything an install puts on a machine, besides CloudNet's data. */
const PUT_THERE = [
  "/etc/systemd/system/cloudnet.service",
  "/etc/systemd/system/aethera-runner.service",
  "/etc/systemd/system/aethera-cloudnet-helper.socket",
  "/etc/systemd/system/aethera-cloudnet-helper@.service",
  "/etc/systemd/system/aethera-cloudnet-files.socket",
  "/etc/systemd/system/aethera-cloudnet-files@.service",
  "/etc/systemd/system/aethera-cloudnet-update.service",
  "/etc/systemd/system/aethera-wireguard.service",
  "/etc/systemd/system/cloudnet.service.d",
  "/usr/local/bin/aethera-runner",
  "/usr/local/bin/aethera-runner.old",
  "/etc/aethera-runner",
  "/var/lib/aethera-runner",
  "/var/lib/aethera/cloudnet-helper",
  "/run/aethera-cloudnet-helper.sock",
  "/run/aethera-cloudnet-files.sock",
];
const DATA = ["/opt/cloudnet", "/var/lib/aethera/cloudnet-backups"];

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let release: string;
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
let cloudnet: typeof import("@/lib/nodes/cloudnet.service");
let client: typeof import("@/lib/networks/cloudnet-client");
let updates: typeof import("@/lib/networks/cloudnet-update");
let access: typeof import("@/lib/networks/network-access");
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
const admin = new mongoose.Types.ObjectId().toString();

function ok(run: Run, what: string): string {
  if (run.status !== 0) throw new Error(`${what} failed (${run.status}): ${run.out}`);
  return run.out;
}

async function until<T>(what: string, look: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeoutMs: number): Promise<T> {
  for (const end = Date.now() + timeoutMs; ; ) {
    const found = await look();
    if (found) return found;
    if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

describe.skipIf(!ENABLED)("CloudNet's update and the uninstall of a CloudNet node", () => {
  beforeAll(async () => {
    harness = up();
    ok(exec(NODE1.name, "apk add --no-cache nmap >/dev/null", { timeoutMs: 5 * MINUTE }), "apk add nmap");
    const runnerVersion = version();
    const keys = generateKeyPairSync("ed25519");
    const releaseKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
    release = mkdtempSync(path.join(os.tmpdir(), "aethera-cnu-release-"));
    const binary = path.join(release, cloudnetAsset("amd64"));
    copyFileSync(cloudnetRunnerBinary(runnerVersion, { releaseKeyPem }), binary);
    const sha256 = { amd64: createHash("sha256").update(readFileSync(binary)).digest("hex"), arm64: "0".repeat(64) };
    const manifest = manifestText(runnerVersion, sha256);
    writeFileSync(path.join(release, MANIFEST_NAME), manifest);
    writeFileSync(path.join(release, SIGNATURE_NAME), sign(null, Buffer.from(manifest), keys.privateKey));

    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.APP_PUBLIC_URL = harness.panelUrl;
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    process.env.AETHERA_CLOUDNET_RUNNER = `${runnerVersion} ${sha256.amd64} ${sha256.arm64}`;
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    cloudnet = await import("@/lib/nodes/cloudnet.service");
    client = await import("@/lib/networks/cloudnet-client");
    updates = await import("@/lib/networks/cloudnet-update");
    access = await import("@/lib/networks/network-access");
    ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;

    const install = { version: runnerVersion, sha256, base: `${harness.panelUrl}${RELEASE_PATH.replace(/\/$/, "")}`, releaseKeyPem };
    panel = new TestPanel({
      host: harness.listenHost,
      port: PANEL_PORT,
      cert: harness.cert,
      key: harness.key,
      routes: [
        ...installScriptWith(install).map((route) => ({
          ...route,
          handler: async () =>
            new Response(withOldCloudnet(installScript({ panelUrl: harness.panelUrl, runnerImage: harness.runnerImage, cloudnet: install })), {
              headers: { "Content-Type": "text/x-shellscript; charset=utf-8" },
            }),
        })),
        ...serveFiles(RELEASE_PATH, release),
        ...(await runnerRoutes()),
      ],
    });
    await panel.start();
    await updates.watchCloudnetUpdates();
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
    let network: { id: string; key: string };
    let installs = 0;

    const add = async () => {
      installs += 1;
      const { createNetwork } = await import("@/lib/networks/network.service");
      const name = `${m.name.split("-").at(-1)}-${installs}`;
      const made = await createNetwork(`Update ${m.name} ${installs}`, name, await nodeMaker(admin));
      const node = await nodes.addNode(name, await nodeMaker(admin), { role: "cloudnet", network: { id: made.id } });
      return { network: made, nodeId: node.nodeId, command: `${setup.cloudnetInstallCommand(harness.panelUrl, node.token, 25565)} --ca-cert ${CA_FILE} --accept-eula` };
    };
    const row = async () => (await nodes.listNodes()).find((n) => n.id === nodeId);
    const there = (at: string) => exec(m.name, `test -e '${at}' || test -L '${at}'`).status === 0;
    const sha = (at: string) => exec(m.name, `sha256sum '/opt/cloudnet/${at}' | cut -d' ' -f1`).out.trim();
    const placed = (which: 0 | 1) => {
      for (const [file, sums] of Object.entries(PLACED)) expect(sha(file), file).toBe(sums[which]);
    };
    const record = () => JSON.parse(ok(exec(m.name, "cat /etc/aethera-runner/cloudnet.json"), "root's record")) as { cloudnetVersion: string };
    const restVersion = async () => {
      const answer = await cloudnet.cloudnetRest(nodeId, { method: "GET", path: "/api/v3/node", query: {} });
      return (JSON.parse(answer.body) as { version?: { versionType?: string } }).version?.versionType;
    };
    const service = async (name: string) => {
      const answer = await cloudnet.cloudnetRest(nodeId, { method: "GET", path: "/api/v3/service", query: {} });
      const all = (JSON.parse(answer.body) as { services: { configuration: { serviceId: { taskName: string; taskServiceId: number; uniqueId: string } }; lifeCycle: string }[] }).services;
      return all.find(({ configuration: { serviceId } }) => `${serviceId.taskName}-${serviceId.taskServiceId}` === name);
    };
    /** Starts the network's update as its Nodes tab does, and waits for its end on the record. */
    const update = async () => {
      const mine = await access.resolveNetworkAccess(network.key, admin);
      await updates.startNetworkCloudnetUpdate(mine!, admin, NEW);
      const started = Date.now();
      const steps = new Set<string>();
      const end = await until("the update's end", async () => {
        const { update: now } = await updates.networkCloudnetView(network.id, true);
        if (now?.nodes[0].step) steps.add(now.nodes[0].step);
        return now && now.state !== "running" && now;
      }, 25 * MINUTE);
      console.log(`--- ${m.name}: ${end.state} after ${Math.round((Date.now() - started) / 1000)} s, seen: ${[...steps].join(", ")}`);
      return end;
    };
    /** No service, unit, user, group, process or firewall rule of the install is on the machine. */
    const nothingLeft = () => {
      for (const at of PUT_THERE) expect(there(at), at).toBe(false);
      expect(exec(m.name, "getent passwd aethera-runner cloudnet; getent group aethera-runner cloudnet").out.trim()).toBe("");
      expect(exec(m.name, "systemctl list-units --all --no-legend 'aethera-*' 'cloudnet*'; systemctl list-unit-files --no-legend 'aethera-*' 'cloudnet*'").out.trim()).toBe("");
      expect(exec(m.name, "pgrep -fa 'aethera-runner|cloudnet' | grep -v pgrep").out.trim()).toBe("");
      expect(exec(m.name, "ip link show dev aethera0").status).not.toBe(0);
      expect(ok(exec(m.name, "ip -4 route show"), "the routes")).not.toMatch(/^unreachable /m);
      expect(ok(exec(m.name, "ufw status"), "ufw status")).toContain("Status: inactive");
      expect(ok(exec(m.name, "LC_ALL=C ufw show added"), "ufw show added")).not.toMatch(/aethera-/);
      // SSH answers, whatever ufw does.
      expect(exec(NODE1.name, `nc -z -w 5 ${m.ip} 22`).status).toBe(0);
    };
    const uninstall = (flags: string) =>
      execAsync(m.name, `curl -fsSL --cacert ${CA_FILE} ${harness.panelUrl}/api/nodes/install.sh | sh -s -- --role cloudnet --uninstall ${flags}`, { timeoutMs: 20 * MINUTE });

    /** Whether the new CloudNet fails to start: the unit looks whose jar lies there. */
    const broken = (on: boolean) =>
      ok(
        exec(
          m.name,
          (on
            ? [
                "mkdir -p /etc/systemd/system/cloudnet.service.d",
                `printf '[Service]\\nExecStartPre=/bin/sh -c "! echo ${PLACED["cloudnet.jar"][1]}  /opt/cloudnet/cloudnet.jar | sha256sum -c --status"\\n' > /etc/systemd/system/cloudnet.service.d/test.conf`,
              ]
            : ["rm -r /etc/systemd/system/cloudnet.service.d"]
          )
            .concat("systemctl daemon-reload")
            .join("\n"),
        ),
        "the drop-in",
      );
    /** A folder no copy can hold whole, as a plugin may make one: closed, with a pipe and a closed folder in it. */
    const PLUGIN = "directory 500\nfifo 644\ndirectory 0\nbefore\nmine";
    const work = "/var/lib/aethera/cloudnet-helper/cloudnet-update";
    const database = "/opt/cloudnet/local/database";
    const plugin = () => exec(m.name, "cd /opt/cloudnet/local/plugin && stat -c '%F %a' . pipe secret && cat data secret/key").out.trim();
    const moved = () => exec(m.name, "ls -A /opt/cloudnet /opt/cloudnet/local /opt/cloudnet/modules | grep -E 'aethera-(old|new)'").out.trim();

    afterAll(() => removeMachine(m.name), 2 * MINUTE);
    beforeEach(({ onTestFailed }) => {
      onTestFailed(() => {
        const journal = exec(m.name, "journalctl -a --no-pager -o short-precise -u aethera-runner -u aethera-cloudnet-update -u 'aethera-cloudnet-helper@*' -u cloudnet -n 120 2>&1");
        console.log(`--- ${m.name}\n${journal.out}`);
      });
    });

    it("1: the CloudNet before is installed, and the panel says that it needs an update", async () => {
      machine(m.name, m.image, m.ip, { systemd: true, packages: ["openssh-server", "iproute2", "procps", "curl", "ca-certificates"] });
      ok(exec(m.name, "for unit in ssh.socket ssh.service; do if systemctl is-enabled --quiet $unit; then systemctl start $unit; fi; done"), "start SSH");
      const added = await add();
      ({ nodeId, network } = added);
      const run = await execAsync(m.name, added.command, { timeoutMs: 20 * MINUTE });
      expect(run.status, run.out).toBe(0);
      await until("its version", async () => (await row())?.cloudnetVersion === OLD, 3 * MINUTE);
      placed(0);
      expect(record().cloudnetVersion).toBe(OLD);
      expect(await restVersion()).toBe("RC16");
      expect(await updates.networkCloudnetView(network.id, true)).toMatchObject({ version: OLD, state: "needed", block: null, update: null });
    }, 35 * MINUTE);

    it("2: a static service runs, with a file of its own", async () => {
      for (const line of [
        // A proxy: the smallest service there is.
        "tasks create Survival VELOCITY",
        "tasks task Survival set staticServices true",
        "tasks task Survival set autoDeleteOnStop false",
        "tasks task Survival set maxHeapMemory 128",
        "tasks task Survival set startPort 26000",
        "version installtemplate local:Survival/default velocity latest",
        "create by Survival 1 --start",
      ]) {
        await client.cloudnetCommand(nodeId, line);
        // The template downloads its Velocity before the service can use it.
        if (line.startsWith("version")) {
          await until("Velocity", () => exec(m.name, "ls /opt/cloudnet/local/templates/Survival/default/*.jar").status === 0, 10 * MINUTE);
        }
      }
      await until("Survival-1", async () => (await service("Survival-1"))?.lifeCycle === "RUNNING", 10 * MINUTE);
      ok(exec(m.name, "echo kept > /opt/cloudnet/local/services/Survival-1/kept.txt"), "a file of the service");
      const made = "umask 022; cd /opt/cloudnet/local && mkdir -p plugin/secret && echo mine > plugin/secret/key && echo before > plugin/data && mkfifo plugin/pipe && chmod 0 plugin/secret && chmod 0500 plugin";
      ok(exec(m.name, `runuser -u cloudnet -- sh -c '${made}'`), "a plugin's folder");
      expect(plugin()).toBe(PLUGIN);
    }, 25 * MINUTE);

    it("3: a runner's user brings no jar of its own: the helper takes only what it lists", async () => {
      const ask = (request: string) =>
        exec(
          m.name,
          `runuser -u aethera-runner -- perl -MIO::Socket::UNIX -e 'my $s = IO::Socket::UNIX->new(Peer => "/run/aethera-cloudnet-helper.sock") or die $!; print $s q(${request}), "\\n"; $s->flush; print <$s>;'`,
        ).out.trim();
      for (const version of ["4.0.0-RC99", OLD]) {
        expect(JSON.parse(ask(JSON.stringify({ verb: "updateCloudnet", id: "abcdefgh1234", version })))).toMatchObject({ ok: false });
      }
      // The right version, with bytes of the runner's user in place of CloudNet's.
      const names = placedFiles(CLOUDNET_CURRENT).map(placedName).join(" ");
      ok(exec(m.name, `runuser -u aethera-runner -- sh -c 'mkdir -p ${DOWNLOADS} && cd ${DOWNLOADS} && for f in ${names}; do echo mine > "$f"; done'`), "planted files");
      expect(JSON.parse(ask(JSON.stringify({ verb: "updateCloudnet", id: "abcdefgh1234", version: NEW })))).toMatchObject({ ok: false });
      expect(there("/var/lib/aethera/cloudnet-helper/cloudnet-update")).toBe(false);
      placed(0);
      ok(exec(m.name, `rm -rf ${DOWNLOADS}`), "the planted files");
      // Nor does CloudNet's user, or anybody's link, start it: the socket is the runner's alone.
      expect(exec(m.name, "runuser -u cloudnet -- test -w /run/aethera-cloudnet-helper.sock").status).not.toBe(0);
    }, 5 * MINUTE);

    it("4: a new CloudNet that does not start is taken back: the node runs the one before, its static service again, and says why", async () => {
      broken(true);
      const before = (await service("Survival-1"))!;
      const end = await update();
      expect(end).toMatchObject({ state: "failed", nodes: [{ state: "failed", back: true, missing: [] }] });
      expect(end.nodes[0].error).toBeTruthy();
      placed(0);
      expect(record().cloudnetVersion).toBe(OLD);
      expect(await restVersion()).toBe("RC16");
      const after = await until("Survival-1 again", async () => service("Survival-1"), 3 * MINUTE);
      expect(after.configuration.serviceId.uniqueId).toBe(before.configuration.serviceId.uniqueId);
      expect(there("/var/lib/aethera/cloudnet-helper/cloudnet-update")).toBe(false);
      expect((await updates.networkCloudnetView(network.id, true)).version).toBe(OLD);
      // Without the one of row 1: the network was made at this panel's version, and its node then said the one before.
      const asked = { action: "NETWORK_CLOUDNET_UPDATED" as const, "details.networkId": network.id, "details.byHand": { $ne: true } };
      const logged = (await ProjectLogModel.find(asked).sort({ _id: 1 }).lean()).map(
        (entry) => (entry.details as { result?: string }).result,
      );
      expect(logged).toEqual(["started", "failed"]);
      expect(plugin()).toBe(PLUGIN);
      expect(moved()).toBe("");
      broken(false);
    }, 30 * MINUTE);

    it.runIf(m.image === DEBIAN_FULL_IMAGE)("4b: a way back that cannot come to its end loses nothing, says so, and is gone again by its unit", async ({ onTestFailed }) => {
      onTestFailed(() => void exec(m.name, `systemctl stop cloudnet; umount ${database}; systemctl start cloudnet`, { timeoutMs: 5 * MINUTE }));
      broken(true);
      // What something is mounted on can be copied, but not be moved aside.
      ok(exec(m.name, `test -d ${database} && mount --bind ${database} ${database}`), "the mount");
      const end = await update();
      expect(end).toMatchObject({ state: "failed", nodes: [{ state: "failed", back: false }] });
      expect(end.nodes[0].error).toMatch(/could not be put back.*local\/database \(EBUSY\).*systemctl start aethera-cloudnet-update/);
      expect(there(work)).toBe(true);
      expect(ok(exec(m.name, "find /opt/cloudnet/.aethera-update/*/settings/local/database -type f"), "the copy").trim()).not.toBe("");
      // All else is back already.
      placed(0);
      broken(false);

      ok(exec(m.name, `systemctl stop cloudnet && umount ${database}`, { timeoutMs: 5 * MINUTE }), "the mount goes");
      ok(exec(m.name, "systemctl start aethera-cloudnet-update"), "the unit");
      await until("the way back, again", () => !there(work), 15 * MINUTE);
      placed(0);
      expect(plugin()).toBe(PLUGIN);
      expect(moved()).toBe("");
      expect(record().cloudnetVersion).toBe(OLD);
      expect(await restVersion()).toBe("RC16");
      expect(there("/opt/cloudnet/local/services/Survival-1/kept.txt")).toBe(true);
    }, 45 * MINUTE);

    it("5: the update: the new CloudNet answers, with its data, its tasks and the static service that ran", async () => {
      const before = await until("Survival-1", async () => {
        const now = await service("Survival-1");
        return now?.lifeCycle === "RUNNING" && now;
      }, 5 * MINUTE);
      const end = await update();
      expect(end).toMatchObject({ state: "done", nodes: [{ state: "done", missing: [] }] });
      placed(1);
      expect(record().cloudnetVersion).toBe(NEW);
      expect(await restVersion()).toBe(NEW.replace(/^.*-/, ""));
      await until("its version", async () => (await row())?.cloudnetVersion === NEW, 3 * MINUTE);
      expect(await updates.networkCloudnetView(network.id, true)).toMatchObject({ version: NEW, state: "current" });
      expect(there("/opt/cloudnet/local/tasks/Survival.json")).toBe(true);
      const after = await until("Survival-1 again", async () => service("Survival-1"), 3 * MINUTE);
      expect(after.configuration.serviceId.uniqueId).toBe(before.configuration.serviceId.uniqueId);
      expect(ok(exec(m.name, "cat /opt/cloudnet/local/services/Survival-1/kept.txt"), "the service's file")).toContain("kept");
      expect(plugin()).toBe(PLUGIN);
      expect(ok(exec(m.name, "stat -c '%U %a' /var/lib/aethera/cloudnet-helper/last-cloudnet-update.json"), "the result")).toContain("root 644");
      // Nothing to do a second time, neither from the panel nor by hand.
      await expect(update()).rejects.toMatchObject({ code: "CLOUDNET_CURRENT" });
      expect(exec(m.name, `aethera-runner update-cloudnet ${NEW}`, { timeoutMs: 2 * MINUTE }).status).not.toBe(0);
      placed(1);
    }, 30 * MINUTE);

    it("6: the uninstall refuses a link in place of a folder, and a mount in one, and nothing is removed", async ({ onTestFailed }) => {
      onTestFailed(() => void exec(m.name, "umount /opt/cloudnet/local/worlds"));
      ok(exec(m.name, "mkdir -p /root/victim && touch /root/victim/file && mv /var/lib/aethera/cloudnet-backups /root/backups 2>/dev/null; ln -s /root/victim /var/lib/aethera/cloudnet-backups"), "the link");
      const run = await uninstall("--yes --purge");
      expect(run.status).not.toBe(0);
      expect(run.out).toContain("is a link");
      expect(there("/root/victim/file")).toBe(true);
      expect(there("/usr/local/bin/aethera-runner")).toBe(true);
      ok(exec(m.name, "rm /var/lib/aethera/cloudnet-backups; mkdir -p /var/lib/aethera/cloudnet-backups && echo archive > /var/lib/aethera/cloudnet-backups/one.tar.gz"), "the backups' folder");
      // Also one of the same disk, which rm would take for CloudNet's own.
      ok(exec(m.name, "mkdir /opt/cloudnet/local/worlds && mount --bind /root/victim /opt/cloudnet/local/worlds"), "the mount");
      const mounted = await uninstall("--yes --purge");
      expect(mounted.status).not.toBe(0);
      expect(mounted.out).toContain("is mounted inside a folder of the node: /opt/cloudnet/local/worlds.");
      expect(there("/root/victim/file")).toBe(true);
      expect(there("/usr/local/bin/aethera-runner")).toBe(true);
      ok(exec(m.name, "umount /opt/cloudnet/local/worlds && rmdir /opt/cloudnet/local/worlds"), "the mount goes");
    }, 5 * MINUTE);

    it("7: the uninstall without the panel leaves nothing but the data, root's alone", async () => {
      await cloudnet.openNodePort(nodeId, { port: 25570, proto: "tcp" }, admin);
      // As in a cluster, with a peer that is nowhere: its interface, route, key and rules are there.
      const peer = { publicKey: Buffer.alloc(32, 7).toString("base64"), host: "198.51.100.7", port: 51820, address: "10.71.5.2" };
      await cloudnet.setNodeWireguard(nodeId, { address: "10.71.5.1", range: "10.71.5.0/24", peers: [peer] });
      ok(exec(m.name, "ip link show dev aethera0"), "the interface");
      expect(ok(exec(m.name, "ip -4 route show"), "the routes")).toMatch(/^unreachable 10\.71\.5\.0\/24 .*metric 4294967294/m);
      await nodes.revokeNode(nodeId, admin);
      ok(exec(m.name, "useradd -m somebody"), "another user");
      // With its own copy of the script: the panel is not asked, and CloudNet is dead.
      ok(exec(m.name, "systemctl kill -s KILL cloudnet; cp /usr/local/lib/aethera/cloudnet-node.sh /root/kept.sh"), "the script on the node");
      const nobody = await execAsync(m.name, "setsid sh /root/kept.sh --role cloudnet --uninstall </dev/null", { timeoutMs: MINUTE });
      expect(nobody.out).toContain("There is nobody to ask");
      expect(there("/usr/local/bin/aethera-runner")).toBe(true);
      const run = await execAsync(m.name, "sh /root/kept.sh --role cloudnet --uninstall --yes", { timeoutMs: 20 * MINUTE });
      expect(run.status, run.out).toBe(0);
      expect(run.out).toContain("Its data stays in /opt/cloudnet and /var/lib/aethera/cloudnet-backups");
      nothingLeft();
      for (const at of DATA) {
        expect(ok(exec(m.name, `stat -c '%U:%G %a' ${at}`), "stat").trim(), at).toBe("root:root 700");
        expect(exec(m.name, `find ${at} \\( ! -user root -o ! -group root -o -perm /077 \\) ! -type l | head`).out.trim(), at).toBe("");
        expect(exec(m.name, `runuser -u somebody -- ls ${at}`).status, at).not.toBe(0);
      }
      expect(there("/opt/cloudnet/local/services/Survival-1/kept.txt")).toBe(true);
    }, 25 * MINUTE);

    it("8: a second time there is nothing to do, and with --purge the data goes too", async () => {
      const again = await uninstall("--yes");
      expect(again.status, again.out).toBe(0);
      expect(again.out).toContain("was removed from this machine before");
      expect(there("/opt/cloudnet")).toBe(true);
      const purge = await uninstall("--yes --purge");
      expect(purge.status, purge.out).toBe(0);
      for (const at of [...DATA, "/var/lib/aethera"]) expect(there(at), at).toBe(false);
      const none = await uninstall("--yes --purge");
      expect(none.status, none.out).toBe(0);
      expect(none.out).toContain("There is no CloudNet node on this machine");
      nothingLeft();
    }, 10 * MINUTE);

    it.runIf(m.image === DEBIAN_FULL_IMAGE)("9: an install that was cut short is uninstalled with its data", async () => {
      const added = await add();
      const run = execAsync(m.name, added.command, { timeoutMs: 20 * MINUTE });
      // In the middle: its users and CloudNet's folder are there, its units not all; a power cut asks no undo.
      await until("CloudNet's folder", () => there("/opt/cloudnet/cloudnet.jar"), 10 * MINUTE);
      ok(exec(m.name, "pkill -KILL -f -- '[-]-role cloudnet'"), "the cut");
      await run;
      expect(there("/etc/aethera-runner/role")).toBe(true);
      const gone = await uninstall("--yes --purge");
      expect(gone.status, gone.out).toBe(0);
      for (const at of DATA) expect(there(at), at).toBe(false);
      nothingLeft();
    }, 25 * MINUTE);
  });
});
