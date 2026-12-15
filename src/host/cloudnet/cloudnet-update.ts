import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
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
import { CLOUDNET_FILE_MAX_BYTES, readLastCloudnetUpdate, readWork, type Phase } from "./helper/cloudnet-work";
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
    if ((await readWork(this.o.helperDir)) || this.download) refuse("An update of CloudNet is under way on this node");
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
