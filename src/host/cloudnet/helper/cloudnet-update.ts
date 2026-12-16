import { rm } from "node:fs/promises";
import path from "node:path";
import { writeWhole } from "../../local/write-whole";
import {
  placedFiles,
  placedName,
  SERVICE_NAME_MAX,
  UPDATE_REASON_MAX,
  UPDATE_SERVICES_MAX,
  type CloudnetRelease,
  type CloudnetUpdateResult,
  type PlacedFile,
} from "../../protocol/cloudnet-releases";
import { printable } from "../../protocol/messages";
import { readSmall } from "../config";
import type { LocalRest } from "../local-rest";
import { asCloudnetTakesIt } from "../service-configuration";
import {
  LAST_CLOUDNET_UPDATE_FILE,
  readWork,
  releaseToUpdateTo,
  sha256Of,
  STAGED_FOLDER,
  workFolder,
  writeWork,
  type CloudnetWork,
  type Phase,
} from "./cloudnet-work";

/**
 * The update of CloudNet itself, run as root by its own unit
 * (aethera-cloudnet-update.service, `aethera-runner cloudnet-update`) from
 * what the helper staged (cloudnet-work.ts): CloudNet stops, its files are
 * swapped, it starts, and it must answer on its REST API as the new version.
 * Anything else, and the files, settings and database before come back.
 *
 * - A unit of its own, not the helper's: CloudNet stops its services one
 *   after another, which takes minutes, and this must outlive the runner and
 *   the panel's patience.
 * - What it does is in work.json before it does it. A stop of the machine
 *   (SIGTERM) goes the way back; a machine that lost its power finds the
 *   work at the next boot and goes the way back then. An update that CloudNet
 *   already answered to is finished instead. Where the way back does not
 *   come to its end, the work stays: the next start of this unit, at the
 *   latest with the machine, goes it again.
 * - Nothing in CloudNet's folder is touched with root's rights
 *   (cloudnet-files.ts runs as CloudNet's user), and what CloudNet answers
 *   decides only whether the update stays.
 * - After a restart CloudNet knows its services no more. It starts those a
 *   task wants by itself; static services that were started by hand are
 *   created anew here under the same name, so each finds its folder.
 */

/** How long the new CloudNet has to answer: it may fetch its libraries first, as at an install. */
export const CLOUDNET_WAIT_MS = 5 * 60_000;
const POLL_MS = 3_000;
const SERVICES_FILE = "services.json";
const SERVICES_MAX_BYTES = 16 * 1024 * 1024;

export interface CloudnetUpdateSystem {
  /** Stops CloudNet and waits until its last service has ended. */
  stopCloudnet(): Promise<void>;
  startCloudnet(): Promise<void>;
  /** cloudnet-files.ts as CloudNet's own user. */
  files: {
    /** Whether the swap can come to its end, and what of the settings no copy can hold. CloudNet still runs. */
    makeReady(o: { id: string; staged: string; files: readonly PlacedFile[] }): Promise<{ no: string | null; leftOut: string[] }>;
    swapIn(o: { id: string; staged: string; files: readonly PlacedFile[] }): Promise<void>;
    /** Resolves to what it left aside, as it holds what has no copy. */
    swapBack(o: { id: string }): Promise<string[]>;
    raiseStopTime(): Promise<boolean>;
  };
}

/** A static service that ran: its name, and the configuration it is created from again, as CloudNet gave it. */
interface Service {
  name: string;
  configuration: Record<string, unknown>;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** The version of the CloudNet that answers `GET /api/v3/node`, as "4.0.0-RC17"; null when it says none. */
export function versionOf(node: unknown): string | null {
  const v = record(record(node)?.version);
  if (!v || ![v.major, v.minor, v.patch].every((n) => typeof n === "number" && Number.isSafeInteger(n))) return null;
  const type = v.versionType;
  const base = `${String(v.major)}.${String(v.minor)}.${String(v.patch)}`;
  return typeof type === "string" && /^[A-Za-z0-9.]{1,32}$/.test(type) && type !== "RELEASE" ? `${base}-${type}` : base;
}

/** The services of `GET /api/v3/service`: name, state and configuration of each that has them. */
function servicesOf(answer: unknown): (Service & { running: boolean; isStatic: boolean; node: unknown })[] {
  const all = record(answer)?.services;
  if (!Array.isArray(all)) return [];
  return all.flatMap((one) => {
    const s = record(one);
    const configuration = record(s?.configuration);
    const id = record(configuration?.serviceId);
    if (!s || !configuration || !id || typeof id.taskName !== "string" || typeof id.taskServiceId !== "number") return [];
    const name = `${id.taskName}${typeof id.nameSplitter === "string" ? id.nameSplitter : "-"}${id.taskServiceId}`;
    if (name.length > SERVICE_NAME_MAX || /\p{C}/u.test(name)) return [];
    return [{ name, configuration, running: s.lifeCycle === "RUNNING", isStatic: configuration.staticService === true, node: id.nodeUniqueId }];
  });
}

export async function runCloudnetUpdate(o: {
  helperDir: string;
  /** CloudNet's version by root's own record (cloudnet.json), and how it is changed there. */
  installed: () => Promise<string>;
  saveVersion: (version: string) => Promise<void>;
  system: CloudnetUpdateSystem;
  rest: LocalRest;
  /** Ends when the unit is stopped. */
  signal: AbortSignal;
  releases?: readonly CloudnetRelease[];
  waitMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
}): Promise<CloudnetUpdateResult | null> {
  const log = o.log ?? (() => {});
  const folder = workFolder(o.helperDir);
  const staged = path.join(folder, STAGED_FOLDER);
  const work = await readWork(o.helperDir);
  if (!work) return null;

  const at = (phase: Phase) => {
    work.phase = phase;
    return writeWork(o.helperDir, work);
  };
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        o.signal.removeEventListener("abort", done);
        resolve();
      }
      o.signal.addEventListener("abort", done);
      if (o.signal.aborted) done();
    });
  const notStopped = () => {
    if (o.signal.aborted) throw new Error("The machine or the update's unit was stopped");
  };

  /** Whether CloudNet answers as `version` in time; not waited for once this is to stop. */
  const answersAs = async (version: string): Promise<boolean> => {
    const until = Date.now() + (o.waitMs ?? CLOUDNET_WAIT_MS);
    while (!o.signal.aborted && Date.now() < until) {
      const said = await o.rest.call("GET", "/api/v3/node", undefined, { signal: o.signal, timeoutMs: 20_000 }).then(versionOf, () => null);
      if (said === version) return true;
      await pause(o.pollMs ?? POLL_MS);
    }
    return false;
  };

  /** The static services that run on this node now; null where CloudNet does not say. */
  const running = async (): Promise<Service[] | null> => {
    try {
      const node = record(record(record(await o.rest.call("GET", "/api/v3/node"))?.lastNodeInfoSnapshot)?.node)?.uniqueId;
      const services = servicesOf(await o.rest.call("GET", "/api/v3/service"));
      return services
        .filter((s) => s.isStatic && s.running && (typeof node !== "string" || s.node === node))
        .slice(0, UPDATE_SERVICES_MAX)
        .map(({ name, configuration }) => ({ name, configuration }));
    } catch (err) {
      log(`CloudNet's services could not be read before the update: ${messageOf(err)}`);
      return null;
    }
  };

  /**
   * Gives services the time to end. CloudNet reads it at its next start, and
   * now where it is alone: in a cluster, reading its config anew puts this
   * node's tasks in place of those of all others. Not known is in one.
   */
  const giveTime = async (): Promise<void> => {
    if (!(await o.system.files.raiseStopTime())) return;
    const nodes = record(await o.rest.call("GET", "/api/v3/cluster"))?.nodes;
    if (Array.isArray(nodes) && nodes.length <= 1) await o.rest.call("POST", "/api/v3/node/reload?type=config");
    else log("CloudNet may be in a cluster, so it is not told to read its config anew: its services have more time to end from its next start on");
  };

  /** The services noted before CloudNet was stopped; none when the update ended before that, null where they are not known. */
  const noted = async (): Promise<Service[] | null> => {
    try {
      return JSON.parse((await readSmall(path.join(folder, SERVICES_FILE), SERVICES_MAX_BYTES)).text) as Service[] | null;
    } catch {
      return [];
    }
  };
  type Again = Pick<CloudnetUpdateResult, "started" | "missing" | "unread">;
  const UNREAD: Again = { started: [], missing: [], unread: true };
  const allMissing = async (): Promise<Again> => {
    const before = await noted();
    return before ? { started: [], missing: before.map((s) => s.name) } : UNREAD;
  };

  /** Starts the services that ran before again; which of them are there after it. */
  const startAgain = async (): Promise<Again> => {
    const before = await noted();
    if (!before) return UNREAD;
    if (!before.length) return { started: [], missing: [] };
    const there = async () => new Set(servicesOf(await o.rest.call("GET", "/api/v3/service")).map((s) => s.name));
    const named = before.map((s) => s.name);
    try {
      for (const service of before) {
        if (o.signal.aborted) break;
        // CloudNet started it itself: its task wants it.
        if ((await there()).has(service.name)) continue;
        // Its end is asked of the list: a start that takes over 30 s is cut off without an answer.
        await o.rest
          .call("POST", "/api/v3/service/create/serviceConfig?start=true", asCloudnetTakesIt(service.configuration), { signal: o.signal })
          .catch((err: unknown) => log(`${printable(service.name)} was not started at once: ${messageOf(err)}`));
      }
      const now = await there();
      return { started: named.filter((n) => now.has(n)), missing: named.filter((n) => !now.has(n)) };
    } catch (err) {
      log(`The static services could not be started again: ${messageOf(err)}`);
      return { started: [], missing: named };
    }
  };

  /** `open`: the way back is not at its end, so the work stays for the next start of this unit. */
  const finish = async (end: Pick<CloudnetUpdateResult, "ok" | "reason" | "back">, services?: Again, open = false) => {
    const result: CloudnetUpdateResult = {
      id: work.id,
      from: work.from,
      version: work.version,
      ok: end.ok,
      at: new Date().toISOString(),
      ...(end.reason !== undefined ? { reason: printable(end.reason).slice(0, UPDATE_REASON_MAX) } : {}),
      ...(end.back !== undefined ? { back: end.back } : {}),
      started: services?.started ?? [],
      missing: services?.missing ?? [],
      ...(services?.unread ? { unread: true as const } : {}),
    };
    await writeWhole(o.helperDir, LAST_CLOUDNET_UPDATE_FILE, `${JSON.stringify(result)}\n`, { dir: 0o755, file: 0o644 });
    if (!open) await rm(folder, { recursive: true, force: true });
    log(result.ok ? `CloudNet is ${work.version} now.` : `CloudNet stays ${work.from}: ${result.reason}`);
    return result;
  };

  const good = async () => {
    await o.saveVersion(work.version);
    return finish({ ok: true }, await startAgain());
  };

  const back = async (why: string) => {
    log(`${why}: back to CloudNet ${work.from}.`);
    await at("back");
    let returned = false;
    try {
      await o.system.stopCloudnet();
      const aside = await o.system.files.swapBack({ id: work.id });
      if (aside.length) why = `${why}. What of CloudNet's settings could not be copied is now in its folder under: ${aside.join(", ")}`;
      returned = true;
    } catch (err) {
      why = `${why}. The CloudNet before could not be put back: ${messageOf(err)}. It is tried again when the machine starts, or now with: systemctl start aethera-cloudnet-update`;
    }
    await o.system.startCloudnet().catch((err: unknown) => log(`CloudNet could not be started: ${messageOf(err)}`));
    // The machine goes down: CloudNet starts with it, from the files that are back.
    if (o.signal.aborted) return finish({ ok: false, reason: why, back: returned }, await allMissing(), !returned);
    const answers = returned && (await answersAs(work.from));
    if (returned && !answers) why = `${why}. The CloudNet before is back in place but does not answer`;
    return finish({ ok: false, reason: why, back: answers }, answers ? await startAgain() : await allMissing(), !returned);
  };

  if (work.phase === "good") {
    // The machine starts: CloudNet with it, and it is asked for the services.
    await answersAs(work.version);
    return good();
  }
  if (work.phase !== "ready") return back("The update was cut short");

  let files: PlacedFile[];
  try {
    // Once more, by this build: the runner may have been updated since the stage.
    files = placedFiles(releaseToUpdateTo(work.version, await o.installed(), o.releases));
    for (const file of files) {
      if ((await sha256Of(path.join(staged, placedName(file)))) !== file.sha256) throw new Error(`CloudNet's ${file.path} is not the one this build pins`);
    }
    const { no, leftOut } = await o.system.files.makeReady({ id: work.id, staged, files });
    if (no) throw new Error(no);
    if (leftOut.length) log(`Not part of the copy the update could go back to, so left as it is: ${printable(leftOut.join(", "))}`);
    notStopped();
  } catch (err) {
    // Nothing of CloudNet was touched.
    return finish({ ok: false, reason: messageOf(err), back: true });
  }

  try {
    const services = await running();
    await writeWhole(folder, SERVICES_FILE, JSON.stringify(services), { dir: 0o755, file: 0o600 });
    await giveTime().catch((err: unknown) => log(`CloudNet's time to stop a service could not be raised: ${messageOf(err)}`));
    await at("stopping");
    log(`Stopping CloudNet ${work.from} and its services...`);
    await o.system.stopCloudnet();
    notStopped();
    await at("swapping");
    await o.system.files.swapIn({ id: work.id, staged, files });
    await at("starting");
    log(`Starting CloudNet ${work.version}...`);
    await o.system.startCloudnet().catch((err: unknown) => {
      log(messageOf(err));
      throw new Error(`CloudNet ${work.version} did not start (journalctl -u cloudnet)`);
    });
    if (!(await answersAs(work.version))) {
      notStopped();
      throw new Error(`CloudNet ${work.version} did not answer within ${Math.round((o.waitMs ?? CLOUDNET_WAIT_MS) / 1000)} s`);
    }
    await at("good");
  } catch (err) {
    return back(messageOf(err));
  }
  return good();
}

export type { CloudnetWork };
