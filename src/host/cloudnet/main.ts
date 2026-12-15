import { lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { writeWhole } from "../local/write-whole";
import { fingerprint, publicKeyOf } from "../protocol/keys";
import { CLOUDNET_CURRENT, type CloudnetUpdateResult, type PlacedFile } from "../protocol/cloudnet-releases";
import { parseLocalClaim, PROTOCOL, type LocalClaim } from "../protocol/messages";
import { releaseArch, RELEASE_PUBLIC_KEY_PEM } from "../protocol/release";
import { pointRunner } from "../runner/address";
import { runChannel, type Timing } from "../runner/channel";
import { enroll } from "../runner/enroll";
import { OrderHandler } from "../runner/order-handler";
import { DEFAULT_STATE_DIR, loadKey, stateDir } from "../runner/state";
import { RunnerTransfers } from "../runner/transfer";
import { RUNNER_VERSION } from "../runner/version";
import { BACKUPS_DIR } from "./backups/store";
import { CloudnetBulk } from "./bulk";
import { CLOUDNET_FOLDER, CloudnetUpdates, updateByHand } from "./cloudnet-update";
import { applyClusterFile, CLUSTER_FOLDER } from "./cluster-file";
import { CLOUDNET_CONFIG_PATH, loadCloudnetConfig, loadRestCredentials, saveCloudnetVersion } from "./config";
import { createDisk } from "./disk";
import { runFilesHelper } from "./files/main";
import { createCloudnetHandlers } from "./handlers";
import { askHelper, type HelperCall } from "./helper-client";
import { makeReady, raiseStopTime, swapBack, swapIn } from "./helper/cloudnet-files";
import { runCloudnetUpdate } from "./helper/cloudnet-update";
import { readWork, stageCloudnetUpdate } from "./helper/cloudnet-work";
import { ClusterKeeper } from "./helper/cluster";
import { linkProblem } from "./helper/links";
import { withLocalFirewall } from "./helper/local-firewall";
import { runHelper } from "./helper/main";
import { peerProblem } from "./helper/peer";
import { HELPER_STATE_DIR, PORTS_FILE } from "./helper/ports";
import { HELPER_RUNTIME_MAX_MS, type HelperRequest } from "./helper/request";
import { cloudnetUpdateSystem, realSystem, startCloudnetUpdateUnit, syncDisk } from "./helper/system";
import { LAST_UPDATE_FILE, OWN_EXE, readLastUpdate, RUNNER_BIN, runUpdate, updateFolder } from "./helper/update";
import { realWireguardSystem } from "./helper/wireguard-system";
import { localRest } from "./local-rest";
import { RestRelay } from "./rest";
import { clearUpdate, fetchUpdate, releaseBase } from "./update";

/**
 * aethera-runner on a CloudNet node: one executable, run by systemd as the
 * user aethera-runner (and, for `helper`, as root on the helper's socket).
 *
 *   version                      print {"version","protocol","role":"cloudnet"}
 *   enroll --panel <https url>   enroll with the token in AETHERA_INSTALL_TOKEN, as a CloudNet node (with
 *                                AETHERA_LOCAL_NODE, a JSON LocalClaim: as the one on the panel's machine)
 *   run                          keep the connection to the panel and carry out its CloudNet orders
 *   point <url>                  the panel's new address, to try at the next connection attempt
 *   helper <instance>            the root helper (systemd's `helper %i`): one request on stdin, one answer on stdout
 *   files <instance>             the files helper (systemd's `files %i`), as CloudNet's user: the same, for a service's files
 *   cloudnet-update              root's unit: an update of CloudNet the helper took in (helper/cloudnet-update.ts)
 *   cloudnet-files <what> …      that unit's work in CloudNet's folder, as CloudNet's user (helper/cloudnet-files.ts)
 *   update-cloudnet [<version>] [--anyway]  the same update by hand, as root, for when the panel's failed;
 *                                --anyway: also while the runner notes a backup under way
 *   wireguard                    as root at boot, before CloudNet: the cluster's WireGuard interface as it was
 *   cloudnet-config              as the user cloudnet, before each start of CloudNet: its cluster into its config
 *
 * It holds no Docker code and runs no program itself: ports and CloudNet's
 * restart go to the root helper, CloudNet's REST API is reached on
 * 127.0.0.1 only.
 */

/** In the state folder: the version of the last runner the panel took a session from (0644). */
export const SESSION_OK_FILE = "session-ok";
/** In the state folder: where the runner puts the build the root helper replaces it with. */
const UPDATE_FOLDER = "update";
/** In the state folder: the files of templates on their way to or from the panel (bulk.ts). */
const BULK_FOLDER = "bulk";
/** Transfers with the panel at once. Each holds two pieces of 8 MiB, and the runner's unit gives it 256 MB in all. */
const TRANSFERS_MAX = 6;
/** The same for the helper: at its fixed place. */
export const UPDATE_DIR = path.join(DEFAULT_STATE_DIR, UPDATE_FOLDER);

const USAGE =
  "Usage: aethera-runner enroll --panel <url> | run | point <url> | helper <instance> | files <instance> | wireguard | cloudnet-config | update-cloudnet [<version>] [--anyway] | version";

/** CloudNet's version by root's own record, read each time: an update changes it. */
const installedCloudnet = async () => (await loadCloudnetConfig(CLOUDNET_CONFIG_PATH)).cloudnetVersion;

/**
 * The runner's own commands never run as root: what root wrote to the state
 * folder (the key, state.json, `point`), the runner as aethera-runner could
 * not read, and the unit would say "not enrolled".
 */
function refuseRoot(command: string): void {
  if (process.getuid?.() === 0) {
    throw new Error(
      `The CloudNet runner does not ${command} as root: run it as the user aethera-runner, ` +
        `as in runuser -u aethera-runner -- aethera-runner ${command} …`,
    );
  }
}

/**
 * The root helper's options for one connection, named by systemd after its
 * peer (`helper %i`): its peer is checked against the owner of the runner's
 * state folder before a byte is read, and a missing name is refused. Its
 * paths are fixed: nothing the runner can set moves them, nor the key an
 * update must be signed with.
 */
export function helperOptions(
  instance: string | undefined,
  io: { input: Readable; output: Writable; signal: AbortSignal },
): Parameters<typeof runHelper>[0] {
  const system = realSystem();
  const log = (line: string) => console.error(`[aethera-helper] ${line}`);
  return {
    input: io.input,
    output: io.output,
    admit: () => peerProblem(instance, DEFAULT_STATE_DIR),
    config: () => loadCloudnetConfig(CLOUDNET_CONFIG_PATH),
    book: path.join(HELPER_STATE_DIR, PORTS_FILE),
    system,
    update: (version) =>
      runUpdate({
        version,
        currentVersion: RUNNER_VERSION,
        updateDir: UPDATE_DIR,
        binPath: RUNNER_BIN,
        ownExe: OWN_EXE,
        publicKeyPem: RELEASE_PUBLIC_KEY_PEM,
        arch: releaseArch(process.arch),
        system,
        machine: async () => ((await loadCloudnetConfig(CLOUDNET_CONFIG_PATH)).local ? linkProblem() : null),
        sessionMarker: path.join(DEFAULT_STATE_DIR, SESSION_OK_FILE),
        resultDir: HELPER_STATE_DIR,
        signal: io.signal,
        log,
      }),
    updateCloudnet: async (r) => {
      // CloudNet starts again at its end, with the rules of the panel's machine around it.
      const problem = (await loadCloudnetConfig(CLOUDNET_CONFIG_PATH)).local ? await linkProblem() : null;
      if (problem) throw new Error(problem);
      return stageCloudnetUpdate({
        ...r,
        helperDir: HELPER_STATE_DIR,
        installed: installedCloudnet,
        source: () => updateFolder(path.join(DEFAULT_STATE_DIR, CLOUDNET_FOLDER)),
        startUnit: startCloudnetUpdateUnit,
      });
    },
    cloudnetUpdating: async () => (await readWork(HELPER_STATE_DIR)) !== null,
    cluster: clusterKeeper(),
    log,
  };
}

function rootOnly(command: string): void {
  if (process.getuid?.() !== 0) throw new Error(`aethera-runner ${command} is root's: run it with sudo`);
}

/** The unit's run: carries out, finishes or takes back the update in root's folder. */
async function cloudnetUpdate(signal: AbortSignal, log: (line: string) => void): Promise<void> {
  rootOnly("cloudnet-update");
  const config = await loadCloudnetConfig(CLOUDNET_CONFIG_PATH);
  await runCloudnetUpdate({
    helperDir: HELPER_STATE_DIR,
    installed: installedCloudnet,
    saveVersion: (version) => saveCloudnetVersion(CLOUDNET_CONFIG_PATH, version),
    // This very program also for CloudNet's user, when another took its name meanwhile.
    system: cloudnetUpdateSystem(config.cloudnetDir, OWN_EXE),
    rest: localRest({
      baseUrl: config.restUrl,
      credentials: async () => loadRestCredentials(DEFAULT_STATE_DIR, (await lstat(DEFAULT_STATE_DIR)).uid),
    }),
    signal,
    log,
  });
}

/** `cloudnet-files`: never as root, whose rights it exists to leave out. */
async function cloudnetFiles(args: string[]): Promise<void> {
  if (process.getuid?.() === 0) throw new Error("cloudnet-files does not run as root");
  const [what, dir, id, staged, files] = args;
  if (what === "stop-time" && args.length === 2) {
    console.log((await raiseStopTime(dir)) ? "changed" : "unchanged");
  } else if (what === "back" && args.length === 3) {
    console.log(JSON.stringify((await swapBack({ dir, id })).slice(0, 20)));
  } else if (what === "ready" && args.length === 5) {
    const { no, leftOut } = await makeReady({ dir, id, staged, files: JSON.parse(files) as PlacedFile[] });
    console.log(JSON.stringify({ no, leftOut: leftOut.slice(0, 20) }));
  } else if (what === "swap" && args.length === 5) {
    await swapIn({ dir, id, staged, files: JSON.parse(files) as PlacedFile[], sync: syncDisk });
  } else {
    throw new Error("Not one of cloudnet-files' uses");
  }
}

/** `update-cloudnet`: the update as the panel orders it, by root's hand on the node (cloudnet-update.ts). */
async function updateCloudnetByHand(version: string, anyway: boolean): Promise<CloudnetUpdateResult> {
  rootOnly("update-cloudnet");
  return updateByHand({
    version,
    anyway,
    backupsDir: BACKUPS_DIR,
    helperDir: HELPER_STATE_DIR,
    installed: installedCloudnet,
    fetch,
    startUnit: startCloudnetUpdateUnit,
    log: (line) => console.log(`[aethera] ${line}`),
  });
}

/** A cluster's part of the helper, at its fixed place. On the panel's own machine the rules of its peers are not ufw's. */
function clusterKeeper(): ClusterKeeper {
  return new ClusterKeeper({
    dir: HELPER_STATE_DIR,
    system: withLocalFirewall(realWireguardSystem(), HELPER_STATE_DIR, async () => !!(await loadCloudnetConfig(CLOUDNET_CONFIG_PATH)).local),
    restartCloudnet: () => realSystem().restartCloudnet(),
  });
}

/**
 * The files helper's options for one connection: the peer is checked as the
 * root helper's is, and CloudNet's folder is the one root's config names.
 */
export function filesHelperOptions(
  instance: string | undefined,
  io: { input: Readable; output: Writable },
): Parameters<typeof runFilesHelper>[0] {
  return {
    ...io,
    admit: () => peerProblem(instance, DEFAULT_STATE_DIR),
    root: async () => (await loadCloudnetConfig(CLOUDNET_CONFIG_PATH)).cloudnetDir,
    log: (line) => console.error(`[aethera-files] ${line}`),
  };
}

/**
 * Ends the helper after HELPER_RUNTIME_MAX_MS, as its unit's RuntimeMaxSec
 * would, unless its request is an update: the unit's limit is an update's
 * (300 s), while the port book's lock and the runner's queue count on every
 * other helper being gone after 90 s. An update is also not ended by SIGTERM
 * (a reboot, the unit's limit): `signal` tells it, and it goes back to the
 * runner before within the unit's TimeoutStopSec.
 */
export function limitHelper(exit: (code: number) => void): {
  request: (r: HelperRequest) => void;
  signal: AbortSignal;
  end: () => void;
} {
  const stop = new AbortController();
  const onStop = () => stop.abort();
  const timer = setTimeout(() => {
    console.error(`[aethera-helper] Not done within ${HELPER_RUNTIME_MAX_MS / 1000} s: ended.`);
    exit(1);
  }, HELPER_RUNTIME_MAX_MS);
  return {
    request: (r) => {
      if (r.verb !== "update") return;
      clearTimeout(timer);
      process.on("SIGTERM", onStop);
    },
    signal: stop.signal,
    end: () => {
      clearTimeout(timer);
      process.off("SIGTERM", onStop);
    },
  };
}

/** AETHERA_LOCAL_NODE, set by the install on the panel's own machine (--force-local); none elsewhere. */
export function localClaimFrom(raw: string | undefined): LocalClaim | undefined {
  if (raw === undefined || raw === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Its text holds the proof's nonce: never in a message.
    throw new Error("AETHERA_LOCAL_NODE is not JSON");
  }
  try {
    return parseLocalClaim(value);
  } catch (err) {
    throw new Error(`AETHERA_LOCAL_NODE is not a claim: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

/**
 * The CloudNet runner's connection to the panel, until `signal` stops it.
 * Refuses to run when it is not enrolled (before anything else), as root,
 * or without its CloudNet config. After each session the panel took it
 * writes SESSION_OK_FILE, which the install and an update wait for.
 */
export async function runCloudnet(options: {
  stateDir: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  timing?: Partial<Timing>;
  log?: (line: string) => void;
  /** The CloudNet config: AETHERA_CLOUDNET_CONFIG or CLOUDNET_CONFIG_PATH when none is given. */
  configPath?: string;
  /** For tests: root's folder of the helper. */
  helperDir?: string;
  /** For tests: the root helper. */
  helper?: (r: HelperRequest, o: { totalMs: number }) => Promise<HelperCall>;
  /** For tests: where the backups of static services are kept. */
  backupsDir?: string;
}): Promise<void> {
  const dir = options.stateDir;
  await runChannel({
    stateDir: dir,
    fetch: options.fetch,
    signal: options.signal,
    timing: options.timing,
    log: options.log,
    takeOff: "remove the node from it (the install script with --role cloudnet --uninstall)",
    // After the state and key are loaded: a runner that is not enrolled says so first.
    orders: async (setup) => {
      // Its systemd unit runs it as aethera-runner.
      refuseRoot("run");
      const config = await loadCloudnetConfig(options.configPath);
      const installed = async () => (await loadCloudnetConfig(options.configPath)).cloudnetVersion;
      const updateDir = path.join(dir, UPDATE_FOLDER);
      // A download a stop cut short, or that the helper took for this runner.
      for (const folder of [updateDir, path.join(dir, CLOUDNET_FOLDER)]) {
        await clearUpdate(folder).catch((err) =>
          setup.log(`The folder of the last update could not be removed (${folder}): ${err instanceof Error ? err.message : String(err)}`),
        );
      }
      const relay = new RestRelay({ baseUrl: config.restUrl, credentials: () => loadRestCredentials(dir) });
      // One count for templates, files and backups: each transfer holds pieces in memory.
      const transfers = new RunnerTransfers(setup.client, { signal: setup.signal, max: TRANSFERS_MAX });
      const disk = await createDisk({
        config,
        backupsDir: options.backupsDir ?? BACKUPS_DIR,
        credentials: () => loadRestCredentials(dir),
        transfers,
        signal: setup.signal,
        log: setup.log,
      });
      const bulk = new CloudnetBulk({
        relay,
        transfers,
        folder: path.join(dir, BULK_FOLDER),
        cloudnetDir: config.cloudnetDir,
        signal: setup.signal,
      });
      await bulk.clear().catch((err: unknown) => setup.log(`The folder for transfers could not be emptied: ${err instanceof Error ? err.message : String(err)}`));
      const handlers = createCloudnetHandlers({
        config,
        disk: disk.handlers,
        diskBusy: disk.busy,
        relay,
        bulk,
        helper: options.helper ?? ((r, o) => askHelper(r, o)),
        store: setup.store,
        update: (pin, install) =>
          fetchUpdate({
            pin,
            ownVersion: RUNNER_VERSION,
            updateDir,
            base: releaseBase(process.env.AETHERA_RELEASE_BASE),
            publicKeyPem: RELEASE_PUBLIC_KEY_PEM,
            arch: releaseArch(process.arch),
            fetch,
            install,
          }),
        lastUpdate: () => readLastUpdate(path.join(HELPER_STATE_DIR, LAST_UPDATE_FILE)),
        cloudnetVersion: installed,
        cloudnetUpdates: (install, diskBusy) =>
          new CloudnetUpdates({
            dir: path.join(dir, CLOUDNET_FOLDER),
            helperDir: options.helperDir ?? HELPER_STATE_DIR,
            installed,
            install,
            diskBusy,
            fetch,
            log: setup.log,
          }),
        log: setup.log,
      });
      return new OrderHandler({
        nodeId: setup.store.state.nodeId,
        panelPublicKey: setup.store.state.panelPublicKey,
        store: setup.store,
        ownSession: setup.ownSession,
        role: "cloudnet",
        handlers,
        log: setup.log,
      });
    },
    onSession: () => writeWhole(dir, SESSION_OK_FILE, RUNNER_VERSION, { file: 0o644 }),
  });
}

export async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === "version" && rest.length === 0) {
    console.log(JSON.stringify({ version: RUNNER_VERSION, protocol: PROTOCOL, role: "cloudnet" }));
    return 0;
  }
  if (command === "enroll") {
    refuseRoot("enroll");
    const panelUrl = option(rest, "--panel");
    const token = process.env.AETHERA_INSTALL_TOKEN ?? "";
    if (!panelUrl) throw new Error("enroll needs --panel <https address of the panel>");
    if (!token) throw new Error("enroll needs the install token in AETHERA_INSTALL_TOKEN");
    const local = localClaimFrom(process.env.AETHERA_LOCAL_NODE);
    const state = await enroll({ panelUrl, token, stateDir: stateDir(), hostname: os.hostname(), role: "cloudnet", local });
    console.log(`[aethera] Enrolled as node "${state.nodeName}" with the panel at ${state.panelUrl}.`);
    const key = await loadKey(stateDir());
    if (key) console.log(`[aethera] Key fingerprint: ${fingerprint(publicKeyOf(key))}`);
    return 0;
  }
  if (command === "run" && rest.length === 0) {
    const stop = new AbortController();
    const abort = () => stop.abort();
    process.once("SIGTERM", abort);
    process.once("SIGINT", abort);
    try {
      console.log(`${new Date().toISOString()} aethera-runner ${RUNNER_VERSION} (cloudnet) starting.`);
      await runCloudnet({ stateDir: stateDir(), signal: stop.signal });
    } finally {
      process.off("SIGTERM", abort);
      process.off("SIGINT", abort);
    }
    return 0;
  }
  if (command === "point") {
    refuseRoot("point");
    console.log(await pointRunner(stateDir(), rest));
    return 0;
  }
  if (command === "helper" && rest.length <= 1) {
    // As root, for one connection to the helper's socket (stdin and stdout).
    const limit = limitHelper((code) => process.exit(code));
    try {
      const io = { input: process.stdin, output: process.stdout, signal: limit.signal };
      await runHelper({ ...helperOptions(rest[0], io), onRequest: limit.request });
    } finally {
      limit.end();
    }
    return 0;
  }
  if (command === "files" && rest.length <= 1) {
    // As CloudNet's user, for one connection to the files socket (stdin and stdout).
    if (process.getuid?.() === 0) throw new Error("The files helper does not run as root: its unit runs it as CloudNet's user");
    await runFilesHelper(filesHelperOptions(rest[0], { input: process.stdin, output: process.stdout }));
    return 0;
  }
  if (command === "cloudnet-update" && rest.length === 0) {
    const stop = new AbortController();
    const abort = () => stop.abort();
    process.on("SIGTERM", abort);
    process.on("SIGINT", abort);
    await cloudnetUpdate(stop.signal, (line) => console.log(`[aethera] ${line}`));
    return 0;
  }
  if (command === "cloudnet-files") {
    await cloudnetFiles(rest);
    return 0;
  }
  const version = rest.filter((one) => one !== "--anyway");
  if (command === "update-cloudnet" && version.length <= 1) {
    const end = await updateCloudnetByHand(version[0] ?? CLOUDNET_CURRENT.version, version.length < rest.length);
    if (end.missing.length) console.log(`[aethera] Start these static services yourself: ${end.missing.join(", ")}`);
    if (end.unread) console.log("[aethera] CloudNet did not say which static services ran before: look whether yours run.");
    if (end.ok) console.log(`[aethera] CloudNet is ${end.version} now.`);
    else console.error(`[aethera] CloudNet was not updated: ${end.reason}`);
    return end.ok ? 0 : 1;
  }
  if (command === "wireguard" && rest.length === 0) {
    console.error(`[aethera-helper] ${await clusterKeeper().up()}`);
    return 0;
  }
  if (command === "cloudnet-config" && rest.length === 0) {
    // What root wrote into CloudNet's folder, CloudNet could not write any more.
    if (process.getuid?.() === 0) throw new Error("cloudnet-config runs as the user cloudnet, not as root");
    console.error(`[aethera] ${await applyClusterFile(path.join(HELPER_STATE_DIR, CLUSTER_FOLDER), { configPath: CLOUDNET_CONFIG_PATH })}`);
    return 0;
  }
  console.error(USAGE);
  return 2;
}
