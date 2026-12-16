import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { MANIFEST_NAME, SIGNATURE_NAME, cloudnetAsset, manifestText } from "@/host/protocol/release";
import { nodeMaker } from "../maker";
import { CA_FILE, DEBIAN_FULL_IMAGE, PANEL_PORT, cloudnetRunnerBinary, exec, execAsync, machine, removeMachine, running, up, version, type Harness, type Run } from "./harness";
import { TestPanel, installScriptWith, runnerRoutes, serveFiles } from "./test-panel";

/**
 * A network that runs: the test panel with its database in this process, and
 * one Debian 12 machine that the real command made its CloudNet node, with
 * the game modes the rows of #58 to #62 ask for, none of their services yet:
 *
 *   Proxy     Velocity, offline mode (the rows' player has no account)
 *   Lobby     Paper, rotating
 *   Survival  Paper, static, kept when it stops
 *
 * The proxy and the lobby are made by the commands the panel shows a new
 * network (first-steps.ts).
 *
 * The install takes about four minutes. NODES_TEST_LIVE_KEEP=<folder> keeps
 * the machine and the panel's database in that folder: the next run with it
 * goes on from there. Whoever sets it removes both.
 */

export const LIVE_MACHINE = { name: "nodes-test-live", image: DEBIAN_FULL_IMAGE, ip: "172.31.250.46" };
/** The last Paper the rows' player can join (mineflayer), which still runs on the node's Java 25. */
export const LIVE_PAPER = "1.21.8";
const KEEP = process.env.NODES_TEST_LIVE_KEEP || null;
const RELEASE_PATH = "/test/cloudnet/";
const TEMPLATES = "/opt/cloudnet/local/templates";
const MINUTE = 60_000;

/** What a kept network is known by. */
interface Kept {
  owner: string;
  networkId: string;
  networkKey: string;
  nodeId: string;
}

export interface LiveNetwork extends Kept {
  /** Where players join, as the stand-ins reach it. */
  proxy: string;
  panel: TestPanel;
  /** Has exactly these services of CloudNet's list run, and no other one in it. */
  running(names: readonly string[]): Promise<void>;
  stop(): Promise<void>;
}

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

/** The CloudNet runner of this checkout as a test release in `dir`, signed with a throwaway key; the routes that serve it. */
function testRelease(harness: Harness, dir: string) {
  const keys = generateKeyPairSync("ed25519");
  const releaseKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const binary = path.join(dir, cloudnetAsset("amd64"));
  copyFileSync(cloudnetRunnerBinary(version(), { releaseKeyPem, name: "cloudnet-test-live" }), binary);
  const sha256 = { amd64: createHash("sha256").update(readFileSync(binary)).digest("hex"), arm64: "0".repeat(64) };
  const manifest = manifestText(version(), sha256);
  writeFileSync(path.join(dir, MANIFEST_NAME), manifest);
  writeFileSync(path.join(dir, SIGNATURE_NAME), sign(null, Buffer.from(manifest), keys.privateKey));
  process.env.AETHERA_CLOUDNET_RUNNER = `${version()} ${sha256.amd64} ${sha256.arm64}`;
  return [
    ...installScriptWith({ version: version(), sha256, base: `${harness.panelUrl}${RELEASE_PATH.replace(/\/$/, "")}`, releaseKeyPem }),
    ...serveFiles(RELEASE_PATH, dir),
  ];
}

async function installed(harness: Harness): Promise<Kept> {
  const { createNetwork } = await import("@/lib/networks/network.service");
  const nodes = await import("@/lib/nodes/node.service");
  const setup = await import("@/lib/nodes/setup");
  const { name, image, ip } = LIVE_MACHINE;
  machine(name, image, ip, { systemd: true, packages: ["openssh-server", "iproute2", "procps"] });
  ok(exec(name, "systemctl start ssh.service"), "start SSH");
  const owner = await nodeMaker(new mongoose.Types.ObjectId().toString());
  const network = await createNetwork("Live", "live", owner);
  const { nodeId, token } = await nodes.addNode("live", owner, { role: "cloudnet", network: { id: network.id } });
  const run = await execAsync(name, `${setup.cloudnetInstallCommand(harness.panelUrl, token, 25565)} --ca-cert ${CA_FILE} --accept-eula`, {
    timeoutMs: 25 * MINUTE,
  });
  ok(run, "the install");
  return { owner, networkId: network.id, networkKey: network.key, nodeId };
}

/** The three game modes, as the header says. */
async function gameModes(nodeId: string): Promise<void> {
  const { cloudnetCommand } = await import("@/lib/networks/cloudnet-client");
  const { FIRST_STEPS } = await import("@/lib/networks/first-steps");
  const { name } = LIVE_MACHINE;
  const lobby = FIRST_STEPS.filter((part) => part.id !== "start")
    .flatMap((part) => part.steps.map((step) => step.command))
    .map((line) => line.replace(/ paper \S+$/, ` paper ${LIVE_PAPER}`));
  const survival = lobby.filter((line) => line.includes("Lobby")).map((line) => line.replaceAll("Lobby", "Survival"));
  const more = ["tasks task Survival set staticServices true", "tasks task Survival set autoDeleteOnStop false"];
  for (const line of [...lobby, ...survival, ...more]) {
    const answer = (await cloudnetCommand(nodeId, line)).join("\n");
    if (!line.startsWith("version ") && !/successfully created|was changed to/.test(answer)) throw new Error(`${line}: ${answer}`);
  }
  // A version's download goes on after its command: the jar is whole once its size stands still.
  for (const jar of ["Proxy/default/velocity.jar", "Lobby/default/paper.jar", "Survival/default/paper.jar"]) {
    let was = 0;
    await until(`${jar} in its template`, () => {
      const size = Number(exec(name, `stat -c %s ${TEMPLATES}/${jar} 2>/dev/null`).out.trim());
      const still = size > 1_000_000 && size === was;
      was = size;
      return still;
    }, 10 * MINUTE);
  }
  ok(
    exec(name, `sed -i 's/^online-mode = true/online-mode = false/' ${TEMPLATES}/Proxy/default/velocity.toml && grep -q '^online-mode = false' ${TEMPLATES}/Proxy/default/velocity.toml`),
    "the proxy's offline mode",
  );
}

export async function startLiveNetwork(): Promise<LiveNetwork> {
  // A machine of its own: node1 is only asked for the certificates.
  const harness = up(console.log, { node1: "as it is" });
  if (KEEP) mkdirSync(KEEP, { recursive: true });
  const folder = KEEP ?? mkdtempSync(path.join(os.tmpdir(), "aethera-live-"));
  const note = path.join(folder, "network.json");
  const kept = existsSync(note) && running(LIVE_MACHINE.name) ? (JSON.parse(readFileSync(note, "utf-8")) as Kept) : null;
  const database = path.join(folder, "db");
  if (!kept) rmSync(database, { recursive: true, force: true });
  for (const part of ["db", "release", "run", "backups"]) mkdirSync(path.join(folder, part), { recursive: true });

  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  const mongo = await MongoMemoryServer.create({ instance: { dbPath: database, storageEngine: "wiredTiger" } });
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.APP_PUBLIC_URL = harness.panelUrl;
  process.env.AETHERA_DATA_DIR = path.join(folder, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(folder, "backups");
  process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
  await (await import("@/lib/db/connection")).connectDB();
  const states = await import("@/lib/networks/network-state");
  const presence = await import("@/lib/nodes/presence");
  // As the panel does when it starts.
  const unfollow = states.followNetworkNodes();
  const panel = new TestPanel({
    host: harness.listenHost,
    port: PANEL_PORT,
    cert: harness.cert,
    key: harness.key,
    routes: [...(kept ? [] : testRelease(harness, path.join(folder, "release"))), ...(await runnerRoutes())],
  });
  await panel.start();

  const stop = async () => {
    unfollow();
    states.forgetNetworkStates();
    await panel.stop();
    presence.forgetAll();
    await mongoose.disconnect();
    await mongo.stop({ doCleanup: !KEEP });
    if (KEEP) return;
    removeMachine(LIVE_MACHINE.name);
    rmSync(folder, { recursive: true, force: true });
  };

  try {
    if (kept) ok(exec(LIVE_MACHINE.name, "systemctl restart aethera-runner"), "restart the runner");
    const network = kept ?? (await installed(harness));
    const { nodeId, networkId } = network;
    const { cloudnetCommand } = await import("@/lib/networks/cloudnet-client");
    await until("the node online", () => presence.isOnline(nodeId), 2 * MINUTE);
    await until("CloudNet's answer", () => cloudnetCommand(nodeId, "tasks list").then(() => true, () => false), 3 * MINUTE);
    if (!kept) {
      await gameModes(nodeId);
      writeFileSync(note, JSON.stringify(network));
    }

    const listed = async () => {
      states.networkChanged(networkId);
      const state = await states.getNetworkState(networkId);
      return state.stale || state.problem ? null : state.services;
    };
    const only = async (names: readonly string[]) => {
      const there = await until("the network's services", listed, 2 * MINUTE);
      for (const { name } of there) if (!names.includes(name)) await cloudnetCommand(nodeId, `service ${name} delete`);
      for (const name of names) {
        const now = there.find((service) => service.name === name);
        if (!now) await cloudnetCommand(nodeId, `create by ${name.replace(/-\d+$/, "")} 1 --start`);
        else if (now.phase === "stopped") await cloudnetCommand(nodeId, `service ${name} start`);
      }
      await until(`only ${names.join(", ") || "nothing"} in the list`, async () => {
        const services = await listed();
        return services?.length === names.length && services.every((service) => names.includes(service.name) && service.phase === "running");
      }, 5 * MINUTE);
    };
    return { ...network, proxy: `${LIVE_MACHINE.ip}:25565`, panel, running: only, stop };
  } catch (err) {
    // A kept machine shows what went wrong.
    if (!KEEP) console.log(exec(LIVE_MACHINE.name, "journalctl -a --no-pager -o short-precise -u aethera-runner -u cloudnet -n 60 2>&1").out);
    await stop();
    throw err;
  }
}
