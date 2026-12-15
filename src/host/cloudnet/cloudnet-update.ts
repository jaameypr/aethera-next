import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HostError } from "../errors";
import {
  cloudnetRelease,
  compareCloudnetVersions,
  placedName,
  releaseDigest,
  UPDATE_REASON_MAX,
  type CloudnetRelease,
  type CloudnetUpdateOrder,
  type CloudnetUpdateResult,
  type CloudnetUpdateState,
} from "../protocol/cloudnet-releases";
import { printable } from "../protocol/messages";
import { notedJobs } from "./backups/journal";
import {
  CLOUDNET_FILE_MAX_BYTES,
  readLastCloudnetUpdate,
  readWork,
  releaseToUpdateTo,
  stageCloudnetUpdate,
  workFolder,
  type Phase,
} from "./helper/cloudnet-work";
import { updateFolder } from "./helper/update";
import { unzipOne } from "./unzip";

/**
 * The runner's part of an update of CloudNet (the order
 * `cloudnet.updateCloudnet`): it downloads the files this build pins for the
 * version asked for into its folder `cloudnet`, and has the root helper take
 * them from there. The helper checks them again and a unit of root's puts
 * them in place (helper/cloudnet-work.ts, helper/cloudnet-update.ts); the
 * runner, which keeps running, tells the panel how far it is.
 */

/** All downloads together: about 7 MiB. */
export const CLOUDNET_DOWNLOAD_MAX_MS = 5 * 60_000;
/** In the runner's state folder: where the helper takes CloudNet's files from. */
export const CLOUDNET_FOLDER = "cloudnet";

const BUSY = "A backup is being made or restored on this node: update CloudNet once that is done";

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Downloads `release` into the new folder `dir`: each file as it lies in CloudNet's folder, by its name there, checked. */
export async function fetchCloudnet(o: {
  release: CloudnetRelease;
  dir: string;
  fetch: typeof fetch;
  maxMs?: number;
}): Promise<void> {
  const maxMs = o.maxMs ?? CLOUDNET_DOWNLOAD_MAX_MS;
  const signal = AbortSignal.timeout(maxMs);
  await rm(o.dir, { recursive: true, force: true });
  await mkdir(o.dir, { mode: 0o700 });
  try {
    for (const file of o.release.files) {
      const res = await o.fetch(file.url, { signal });
      if (res.url && !res.url.startsWith("https://")) throw new Error(`${file.name} is not at an https address`);
      if (!res.ok || !res.body) throw new Error(`The download of ${file.name} was answered with ${res.status}`);
      const parts: Uint8Array[] = [];
      let bytes = 0;
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        bytes += part.length;
        if (bytes > CLOUDNET_FILE_MAX_BYTES) throw new Error(`${file.name} is larger than ${CLOUDNET_FILE_MAX_BYTES} bytes`);
        parts.push(part);
      }
      const data = Buffer.concat(parts);
      if (createHash("sha256").update(data).digest("hex") !== file.sha256) {
        throw new Error(`${file.name} is not the one this build pins (its SHA-256 differs)`);
      }
      const zip = file.to.startsWith("zip:") ? file.to.slice("zip:".length) : null;
      const placed = { path: zip ?? file.to, sha256: file.inner ?? file.sha256 };
      await writeFile(path.join(o.dir, placedName(placed)), zip ? unzipOne(data, zip, CLOUDNET_FILE_MAX_BYTES) : data, {
        flag: "wx",
        mode: 0o600,
      });
    }
  } catch (err) {
    if (signal.aborted) throw new Error(`CloudNet was not downloaded within ${Math.round(maxMs / 1000)} s`);
    throw err;
  }
}

const STEP: Record<Phase, "stop" | "start" | "back"> = {
  ready: "stop",
  stopping: "stop",
  swapping: "stop",
  starting: "start",
  good: "start",
  back: "back",
};

/** An update of CloudNet as the runner sees it: the download is its own, the rest is root's, read from root's files. */
export class CloudnetUpdates {
  private download: { id: string; version: string } | null = null;
  /** An update that ended before root's part of it began. */
  private ended: CloudnetUpdateResult | null = null;

  constructor(
    private readonly o: {
      /** <state>/cloudnet */
      dir: string;
      /** Root's folder of the helper. */
      helperDir: string;
      /** CloudNet's version by root's record, read each time. */
      installed: () => Promise<string>;
      /** Asks the helper to take the files in `dir`. */
      install: (order: { id: string; version: string }) => Promise<void>;
      /** A backup is made or restored on this node now: its service is not stopped under it. */
      diskBusy: () => boolean;
      fetch: typeof fetch;
      releases?: readonly CloudnetRelease[];
      log?: (line: string) => void;
    },
  ) {}

  /** Its files are downloaded now; from there on it is root's work (underWay). */
  get downloading(): boolean {
    return this.download !== null;
  }

  /** Whether an update is under way, its download or root's part. */
  async underWay(): Promise<boolean> {
    return this.downloading || (await readWork(this.o.helperDir)) !== null;
  }

  /**
   * Begins the update `order` names; refused (UPDATE_REFUSED) when it is none
   * this build knows, or one is under way, and BACKUP_BUSY while a backup is
   * made or restored: the panel waits for that one and asks again.
   */
  async start(order: CloudnetUpdateOrder): Promise<{ state: "updating" }> {
    const refuse = (message: string): never => {
      throw new HostError("UPDATE_REFUSED", message);
    };
    const release = cloudnetRelease(order.version, this.o.releases);
    if (!release) throw new HostError("UPDATE_REFUSED", `This runner does not know CloudNet ${order.version}: update the runner first`);
    if (releaseDigest(release) !== order.digest) refuse(`The panel and this runner do not mean the same files by CloudNet ${order.version}`);
    const from = await this.o.installed();
    const newer = compareCloudnetVersions(order.version, from);
    if (newer === null || newer <= 0) refuse(`CloudNet ${order.version} is not newer than the one installed (${from})`);
    const work = await readWork(this.o.helperDir);
    if (work || this.download) {
      // One whose way back did not come to its end: the helper starts its unit again, and refuses this.
      if (work?.phase === "back") await this.o.install({ id: order.id, version: order.version }).catch(() => {});
      refuse(
        work?.phase === "back"
          ? "The CloudNet before the last update is still being put back on this node (journalctl -u aethera-cloudnet-update)"
          : "An update of CloudNet is under way on this node",
      );
    }
    // Nothing is waited for from here to the next line: a backup that would begin asks for it (handlers.ts).
    if (this.o.diskBusy()) throw new HostError("BACKUP_BUSY", BUSY);
    this.download = { id: order.id, version: order.version };
    this.ended = null;
    this.o.log?.(`CloudNet is updated from ${from} to ${order.version}, on the panel's order.`);
    void this.carryOut(order, release, from);
    return { state: "updating" };
  }

  private async carryOut(order: CloudnetUpdateOrder, release: CloudnetRelease, from: string): Promise<void> {
    try {
      await fetchCloudnet({ release, dir: this.o.dir, fetch: this.o.fetch });
      if (this.o.diskBusy()) throw new Error(BUSY);
      await this.o.install({ id: order.id, version: order.version });
    } catch (err) {
      const reason = printable(messageOf(err)).slice(0, UPDATE_REASON_MAX) || "Failed";
      this.o.log?.(`CloudNet was not updated: ${reason}`);
      // Nothing of CloudNet was touched: it runs on.
      this.ended = { id: order.id, from, version: order.version, ok: false, at: new Date().toISOString(), reason, back: true, started: [], missing: [] };
    } finally {
      this.download = null;
      await rm(this.o.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async state(): Promise<CloudnetUpdateState> {
    // First what ended, then what runs: an update that ends in between is then in neither, and asked for again.
    const work = await readWork(this.o.helperDir).catch(() => null);
    const filed = await readLastCloudnetUpdate(this.o.helperDir).catch(() => null);
    // Root's word over the runner's on the same one: the helper may have taken it although its answer was lost.
    const last = this.ended && filed?.id !== this.ended.id ? this.ended : filed;
    const running = work
      ? { id: work.id, version: work.version, step: STEP[work.phase] }
      : this.download
        ? { ...this.download, step: "download" as const }
        : null;
    return { installed: await this.o.installed(), running, last };
  }
}

/** Refuses while the runner notes a backup or a restore: the update would stop CloudNet, and its services, under it. */
async function refuseOverBackup(backupsDir: string, version: string): Promise<void> {
  const anyway = `To update all the same: aethera-runner update-cloudnet ${version} --anyway`;
  const jobs = await notedJobs(backupsDir).catch((err: unknown) => {
    throw new HostError("BACKUP_BUSY", `Whether a backup is being made or restored here is not known: ${messageOf(err)}. ${anyway}`);
  });
  if (!jobs.length) return;
  const said = jobs.slice(0, 5).map(({ service, work }) => (work === "create" ? `a backup of ${service} is being made` : `${service} is being restored`));
  throw new HostError(
    "BACKUP_BUSY",
    `On this node ${said.join(", ")}: run this command again once that is done. If nothing is being done there any more, ` +
      `systemctl restart aethera-runner brings what was left to its end. ${anyway}`,
  );
}

/**
 * The update by root's hand on the node: root downloads the files itself,
 * nothing of the runner's folder or the panel is used, and the same unit does
 * the work. `anyway`: also where the runner notes a backup under way, as when
 * the runner is broken; its notes stay, so it ends a restore later.
 */
export async function updateByHand(o: {
  version: string;
  anyway: boolean;
  backupsDir: string;
  helperDir: string;
  installed: () => Promise<string>;
  fetch: typeof fetch;
  startUnit: () => Promise<void>;
  log: (line: string) => void;
  releases?: readonly CloudnetRelease[];
  pollMs?: number;
}): Promise<CloudnetUpdateResult> {
  const { version, helperDir, installed, log, releases } = o;
  const release = releaseToUpdateTo(version, await installed(), releases);
  const refuse = async () => {
    if (!o.anyway) await refuseOverBackup(o.backupsDir, version);
  };
  await refuse();
  // Under a folder of root's alone, as updateFolder wants its parent.
  const own = await mkdtemp(path.join(os.tmpdir(), "aethera-update-cloudnet-"));
  const dir = path.join(own, CLOUDNET_FOLDER);
  const id = `byhand${Date.now().toString(36)}`;
  try {
    log(`Fetching CloudNet ${version}...`);
    await fetchCloudnet({ release, dir, fetch: o.fetch });
    // One that began meanwhile. From the next step on, the runner begins none.
    await refuse();
    await stageCloudnetUpdate({ id, version, helperDir, installed, source: () => updateFolder(dir), startUnit: o.startUnit, releases });
  } finally {
    await rm(own, { recursive: true, force: true });
  }
  log("CloudNet stops its services one after another, then starts as the new version: this takes minutes.");
  log("It goes on when this command is ended (journalctl -fu aethera-cloudnet-update).");
  // Its word comes first; the folder stays where the way back did not come to its end.
  while (await lstat(workFolder(helperDir)).then(() => true, () => false)) {
    if ((await readLastCloudnetUpdate(helperDir).catch(() => null))?.id === id) break;
    await new Promise((resolve) => setTimeout(resolve, o.pollMs ?? 2000));
  }
  const last = await readLastCloudnetUpdate(helperDir);
  if (last?.id !== id) throw new Error("The update did not say how it ended: see journalctl -u aethera-cloudnet-update");
  return last;
}
