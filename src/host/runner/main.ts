import os from "node:os";
import { fingerprint, publicKeyOf } from "../protocol/keys";
import { guardHost } from "../guard";
import { parseAllowedImages } from "../rules/images";
import { createLocalHost } from "../local";
import { enroll } from "./enroll";
import { runRunner } from "./runner";
import { loadKey, stateDir } from "./state";
import { keepBackupFolderClean } from "./sweep";
import { RUNNER_VERSION } from "./version";

/**
 * aethera-runner: the program on a node.
 *
 *   enroll --panel <https url>   enroll with the token in AETHERA_INSTALL_TOKEN
 *   run                          keep the connection to the panel (the container's command)
 *   version                      print the version
 *
 * The orders it carries out act on this machine through a host that checks
 * every argument itself (guard.ts).
 */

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
    const host = guardHost(createLocalHost(), { allowedImages });
    keepBackupFolderClean(host, { signal: stop.signal });
    await runRunner({ stateDir: stateDir(), host, signal: stop.signal });
    return 0;
  }
  console.error("Usage: aethera-runner enroll --panel <url> | run | version");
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
