import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { writeWhole } from "../local/write-whole";
import { fingerprint, publicKeyOf } from "../protocol/keys";
import { PROTOCOL } from "../protocol/messages";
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
import { CLOUDNET_CONFIG_PATH, loadCloudnetConfig, loadRestCredentials } from "./config";
import { createDisk } from "./disk";
import { runFilesHelper } from "./files/main";
import { createCloudnetHandlers } from "./handlers";
import { askHelper, type HelperCall } from "./helper-client";
import { runHelper } from "./helper/main";
import { peerProblem } from "./helper/peer";
import { HELPER_STATE_DIR, PORTS_FILE } from "./helper/ports";
import { HELPER_RUNTIME_MAX_MS, type HelperRequest } from "./helper/request";
import { realSystem } from "./helper/system";
import { LAST_UPDATE_FILE, readLastUpdate, RUNNER_BIN, runUpdate } from "./helper/update";
import { RestRelay } from "./rest";
import { clearUpdate, fetchUpdate, releaseBase } from "./update";

/**
 * aethera-runner on a CloudNet node: one executable, run by systemd as the
 * user aethera-runner (and, for `helper`, as root on the helper's socket).
 *
 *   version                      print {"version","protocol","role":"cloudnet"}
 *   enroll --panel <https url>   enroll with the token in AETHERA_INSTALL_TOKEN, as a CloudNet node
 *   run                          keep the connection to the panel and carry out its CloudNet orders
 *   point <url>                  the panel's new address, to try at the next connection attempt
 *   helper <instance>            the root helper (systemd's `helper %i`): one request on stdin, one answer on stdout
 *   files <instance>             the files helper (systemd's `files %i`), as CloudNet's user: the same, for a service's files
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

const USAGE = "Usage: aethera-runner enroll --panel <url> | run | point <url> | helper <instance> | files <instance> | version";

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
export function helperOptions(instance: string | undefined, io: { input: Readable; output: Writable }): Parameters<typeof runHelper>[0] {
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
        publicKeyPem: RELEASE_PUBLIC_KEY_PEM,
        arch: releaseArch(process.arch),
        system,
        sessionMarker: path.join(DEFAULT_STATE_DIR, SESSION_OK_FILE),
        resultDir: HELPER_STATE_DIR,
        log,
      }),
    log,
  };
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
 * other helper being gone after 90 s.
 */
export function limitHelper(exit: (code: number) => void): { request: (r: HelperRequest) => void; end: () => void } {
  const timer = setTimeout(() => {
    console.error(`[aethera-helper] Not done within ${HELPER_RUNTIME_MAX_MS / 1000} s: ended.`);
    exit(1);
  }, HELPER_RUNTIME_MAX_MS);
  const end = () => clearTimeout(timer);
  return {
    request: (r) => {
      if (r.verb === "update") end();
    },
    end,
  };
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
    // After the state and key are loaded: a runner that is not enrolled says so first.
    orders: async (setup) => {
      // Its systemd unit runs it as aethera-runner.
      refuseRoot("run");
      const config = await loadCloudnetConfig(options.configPath);
      const updateDir = path.join(dir, UPDATE_FOLDER);
      // A download a stop cut short, or that the helper took for this runner.
      await clearUpdate(updateDir).catch(() => {});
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
    const state = await enroll({ panelUrl, token, stateDir: stateDir(), hostname: os.hostname(), role: "cloudnet" });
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
      await runHelper({ ...helperOptions(rest[0], { input: process.stdin, output: process.stdout }), onRequest: limit.request });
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
  console.error(USAGE);
  return 2;
}
