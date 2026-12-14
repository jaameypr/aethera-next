import os from "node:os";
import { fingerprint, publicKeyOf } from "../protocol/keys";
import { guardHost } from "../guard";
import { parseAllowedImages } from "../rules/images";
import { HARDENING_ENV, hardeningStartLog } from "../rules/hardening";
import { createLocalHost } from "../local";
import { defaultLocalHostDeps } from "../local/deps";
import { getDockerClient } from "../local/docker-client";
import { pullImage } from "@pruefertit/docker-orchestrator";
import { INTERNAL_PANEL_URL, isRunnerPanelUrl } from "../protocol/messages";
import { removePoint, withoutTrailingSlashes, writePoint } from "./address";
import { enroll } from "./enroll";
import { runRunner } from "./runner";
import {
  helperOptions,
  confirmUpdate,
  dockerForUpdate,
  lastUpdateFailure,
  RunnerUpdater,
  runUpdateHelper,
  type UpdateDocker,
} from "./self-update";
import { loadKey, loadState, stateDir } from "./state";
import { keepBackupFolderClean, removeLeftoverProbes } from "./sweep";
import { RUNNER_VERSION } from "./version";

/**
 * aethera-runner: the program on a node.
 *
 *   enroll --panel <https url>   enroll with the token in AETHERA_INSTALL_TOKEN
 *   run                          keep the connection to the panel (the container's command)
 *   point <url>                  the panel's new address, to try at the next connection
 *                                attempt (the panel moved, and this node was not told)
 *   update-helper --container <name or id> --image <image@sha256:…> [--server-hardening on|off]
 *                                replace the runner's container with one of the image
 *                                (self-update.ts); run from the new image, by the runner
 *                                or by the install command's --update (which may change
 *                                AETHERA_SERVER_HARDENING with it)
 *   version                      print the version
 *
 * The orders it carries out act on this machine through a host that checks
 * every argument itself (guard.ts).
 */

/** Docker for an update, reached at its first use (a runner that is not enrolled stops before). */
function updateDocker(): UpdateDocker {
  let real: Promise<UpdateDocker> | null = null;
  const docker = () =>
    (real ??= getDockerClient().then((client) => dockerForUpdate(client, (image) => pullImage(client, image))));
  return {
    inspect: async (ref) => (await docker()).inspect(ref),
    imageInfo: async (ref) => (await docker()).imageInfo(ref),
    pull: async (image) => (await docker()).pull(image),
    create: async (options) => (await docker()).create(options),
    start: async (id) => (await docker()).start(id),
    stop: async (id, seconds) => (await docker()).stop(id, seconds),
    rename: async (id, name) => (await docker()).rename(id, name),
    remove: async (id) => (await docker()).remove(id),
    connect: async (network, id, aliases) => (await docker()).connect(network, id, aliases),
    versionOf: async (image) => (await docker()).versionOf(image),
  };
}

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

export async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === "version") {
    console.log(RUNNER_VERSION);
    return 0;
  }
  if (command === "enroll") {
    const panelUrl = option(rest, "--panel");
    const token = process.env.AETHERA_INSTALL_TOKEN ?? "";
    if (!panelUrl) throw new Error("enroll needs --panel <https address of the panel>");
    if (!token) throw new Error("enroll needs the install token in AETHERA_INSTALL_TOKEN");
    const state = await enroll({ panelUrl, token, stateDir: stateDir(), hostname: os.hostname() });
    console.log(`[aethera] Enrolled as node "${state.nodeName}" with the panel at ${state.panelUrl}.`);
    // The install script repeats this line at its end; Admin → Nodes shows the same.
    const key = await loadKey(stateDir());
    if (key) console.log(`[aethera] Key fingerprint: ${fingerprint(publicKeyOf(key))}`);
    return 0;
  }
  if (command === "run") {
    const stop = new AbortController();
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => stop.abort());
    console.log(`${new Date().toISOString()} aethera-runner ${RUNNER_VERSION} starting.`);
    // The images allowed on this node besides itzg/minecraft-server: its own
    // list, so no order can make it run another (see guard.ts).
    const allowedImages = parseAllowedImages(process.env.AETHERA_ALLOWED_IMAGES);
    if (allowedImages.length) console.log(`[aethera] Images allowed besides itzg/minecraft-server: ${allowedImages.join(", ")}`);
    // Server hardening as this runner applies it to its servers' containers.
    const hardening = hardeningStartLog(process.env[HARDENING_ENV]);
    console.log(`[aethera] ${hardening.line}`);
    if (hardening.warning) console.warn(`[aethera] ${hardening.warning}`);
    const state = await loadState(stateDir());
    const local = createLocalHost(defaultLocalHostDeps, { hostId: state?.nodeId ?? "runner" });
    // The firewall's list stops following Docker, and its timers end, with the runner.
    stop.signal.addEventListener("abort", () => local.firewall.stop(), { once: true });
    const host = guardHost(local, { allowedImages });
    keepBackupFolderClean(host, { signal: stop.signal });
    void removeLeftoverProbes(local.ports);
    const docker = updateDocker();
    const updater = new RunnerUpdater({ docker, stateDir: stateDir(), log: (line) => console.log(`[aethera] ${line}`) });
    await runRunner({
      stateDir: stateDir(),
      host,
      signal: stop.signal,
      routing: { start: () => local.routing.start() },
      firewall: { start: () => local.firewall.start() },
      updater: {
        selfImage: () => updater.selfImage(),
        update: (image) => updater.update(image),
        lastFailure: () => lastUpdateFailure(stateDir()),
      },
      onSession: async () => confirmUpdate(stateDir(), await updater.selfImage()),
    });
    return 0;
  }
  if (command === "update-helper") {
    return runUpdateHelper({ docker: updateDocker(), stateDir: stateDir(), ...helperOptions(rest) });
  }
  if (command === "point") {
    // Run beside `run` (docker exec): it writes a file the running runner
    // reads at its next connection attempt, and removes once it took it.
    if (rest.length !== 1) throw new Error("point needs the panel's address, and nothing more: point <url>");
    const url = withoutTrailingSlashes(rest[0]);
    if (!isRunnerPanelUrl(url)) {
      throw new Error(
        `Not an address the runner talks to: give the panel's https address (or ${INTERNAL_PANEL_URL} on the panel's own machine)`,
      );
    }
    const state = await loadState(stateDir());
    if (!state) throw new Error("This runner is not enrolled: there is no panel to point it to.");
    if (url === state.panelUrl) {
      await removePoint(stateDir());
      console.log(`[aethera] The runner talks to ${url} already.`);
      return 0;
    }
    await writePoint(stateDir(), url);
    console.log(
      `[aethera] The runner tries ${url} at its next connection attempt: when the panel at ${state.panelUrl} stops answering, within a minute.`,
    );
    return 0;
  }
  console.error(
    "Usage: aethera-runner enroll --panel <url> | run | point <url> | update-helper --container <c> --image <i> | version",
  );
  return 2;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(`[aethera] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
