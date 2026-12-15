import { createGunzip } from "node:zlib";
import { pipeline, Readable } from "node:stream";
import { HostError } from "../../errors";
import {
  BACKUP_BYTES_MAX,
  BACKUP_ENTRIES_MAX,
  BACKUP_JOBS_MAX,
  type BackupKept,
  type BackupList,
  type BackupMade,
  type BackupRestored,
  type BackupRunning,
  type SaveState,
} from "../../protocol/cloudnet-files";
import { receiveMargin } from "../../limits";
import type { FilesClient } from "../files/client";
import type { ServiceControl, ServiceFacts, ServiceMade } from "./control";
import type { BackupJournal, RestoreNoted } from "./journal";
import type { Maintenance } from "./maintenance";
import { pause } from "./pause";
import type { Saving } from "./saving";
import { PER_ENTRY_BYTES, type BackupStore } from "./store";

/**
 * Making and restoring the backups of static services: one job per service
 * at a time, two on the node.
 *
 * Create reads the files of a server that keeps running. Saving is off while
 * they are read (saving.ts).
 *
 * Restore unpacks next to the service's folder first, while the service
 * still runs: an archive that is damaged, or a disk that is full, ends it
 * with nothing changed. Then the service is told to stop on its own console,
 * CloudNet kept from starting it by itself (maintenance.ts), its folder
 * replaced once no process works in it any more, and the service started.
 * Whatever fails up to there puts the folder from before back and starts it
 * again.
 */

export interface JobTiming {
  /** How long a service may take to stop by itself. One that still starts takes its time first. */
  stopMs: number;
  /** How long after that CloudNet may take to end it. */
  forceMs: number;
  /** Between two looks whether it stopped. */
  lookMs: number;
  /** How long CloudNet may take to say that it runs again. */
  startMs: number;
  /** The pauses between the tries to finish a restore that was cut short; the last repeats. */
  retryMs: number[];
}

const TIMING: JobTiming = { stopMs: 4 * 60_000, forceMs: 2 * 60_000, lookMs: 1000, startMs: 20_000, retryMs: [5_000, 15_000, 60_000] };

/** How often a start in the moment between stop and swap is answered with another stop. */
const START_RACES_MAX = 3;

interface Again {
  made: ServiceMade | null;
  configuration: Record<string, unknown> | null;
}

const said = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class ServiceBackups {
  private readonly running = new Map<string, BackupRunning>();
  private readonly finishing = new Set<string>();
  private readonly timing: JobTiming;

  constructor(
    private readonly d: {
      store: BackupStore;
      journal: BackupJournal;
      control: Pick<ServiceControl, "facts" | "ownNode" | "command" | "force" | "start" | "createAgain">;
      files: Pick<FilesClient, "measure" | "pack" | "unpack" | "swap" | "swapBack" | "settle" | "working">;
      saving: Pick<Saving, "off" | "on" | "recover">;
      maintenance: Pick<Maintenance, "on" | "off">;
      log: (line: string) => void;
      signal?: AbortSignal;
      timing?: Partial<JobTiming>;
    },
  ) {
    this.timing = { ...TIMING, ...d.timing };
  }

  /** A backup is made or restored now: the runner is not to be replaced. */
  get busy(): boolean {
    return this.running.size > 0 || this.finishing.size > 0;
  }

  /** Refuses a change to the files of a service whose folder is being replaced. */
  assertKept(service: string): void {
    if (this.running.get(service)?.work === "restore" || this.d.journal.now.restores[service]) {
      throw new HostError("BACKUP_BUSY", "A backup of this service is being restored, so its files are not changed now");
    }
  }

  async list(): Promise<BackupList> {
    const running = [...this.running.values()];
    for (const [service, { backup }] of Object.entries(this.d.journal.now.restores)) {
      if (!this.running.has(service)) running.push({ backup, service, work: "restore" });
    }
    return { backups: await this.d.store.list(), running: running.slice(0, 16) };
  }

  async create(service: string, backup: string): Promise<BackupMade> {
    return this.job({ service, backup, work: "create" }, () => this.noted(service, async () => {
      const { files, saving, store } = this.d;
      const sum = await files.measure(service);
      if (sum.entries > BACKUP_ENTRIES_MAX || sum.bytes > BACKUP_BYTES_MAX) {
        throw new HostError("TOO_LARGE", "The service's folder holds more than a backup may");
      }
      await store.assertRoom(sum);
      const before = await this.staticFacts(service);
      let saved: SaveState = "stopped";
      let off = false;
      try {
        if (before?.running && before.saves) {
          off = true;
          saved = (await saving.off(service, before.uniqueId)) ? "saved" : "unconfirmed";
        } else if (before?.running) {
          saved = "none";
        }
        const { bytes } = await files.pack(service, [], true);
        return await store.keep({ backup, service, saved: () => this.savedAfter(service, before, saved) }, bytes);
      } finally {
        if (off) await saving.on(service);
      }
    }));
  }

  /** On disk while `work` makes a backup, for who cannot ask this runner: root, updating CloudNet by hand. */
  private async noted<T>(service: string, work: () => Promise<T>): Promise<T> {
    const { journal } = this.d;
    const others = (all: string[]) => all.filter((one) => one !== service);
    await journal.change((j) => {
      j.creates = [...others(j.creates), service];
    });
    try {
      return await work();
    } finally {
      // The backup is as good without this: the next change, or start, takes it out.
      await journal.change((j) => void (j.creates = others(j.creates))).catch(() => {});
    }
  }

  /** `saved`, unless the server was started or stopped while its files were read: then it wrote as it liked. */
  private async savedAfter(service: string, before: ServiceFacts | null, saved: SaveState): Promise<SaveState> {
    if (saved === "none" || saved === "unconfirmed") return saved;
    const now = await this.d.control.facts(service).catch(() => undefined);
    if (now === undefined) return "unconfirmed";
    if (saved === "stopped") return now?.running ? "unconfirmed" : "stopped";
    const same = now?.running && now.uniqueId === before!.uniqueId && now.connectedAt === before!.connectedAt;
    return same ? "saved" : "unconfirmed";
  }

  async restore(service: string, backup: string): Promise<BackupRestored> {
    return this.job({ service, backup, work: "restore" }, () =>
      this.d.store.using(backup, async (kept) => {
        if (kept.service !== service) throw new HostError("REFUSED", "This backup is another service's");
        const { files, journal, maintenance } = this.d;
        await this.staticFacts(service);
        const { free } = await files.measure(service);
        const size = kept.bytes + kept.entries * PER_ENTRY_BYTES;
        if (size + receiveMargin(size) > free) {
          throw new HostError("NO_DISK_ROOM", "The node's disk has not enough free space to restore this backup");
        }
        const note = (more: Partial<RestoreNoted>) =>
          journal.change((j) => {
            j.restores[service] = { backup, made: null, run: false, back: false, ...more };
          });
        let before: ServiceFacts | null = null;
        let undo = false;
        // From here on something lies next to the service's folder that must go again.
        await note({});
        try {
          await files.unpack(service, backup, { entries: kept.entries, bytes: kept.bytes }, this.unpacked(kept));
          before = await this.staticFacts(service);
          if (!before?.running) {
            await this.putInPlace(service, backup);
            return { started: false };
          }
          const made = { task: before.task, number: before.number, node: before.node };
          await note({ made, run: true });
          await maintenance.on(before.task, service);
          await this.putInPlace(service, backup);
          undo = true;
          await this.startAgain(service, { made, configuration: before.configuration });
          undo = false;
          // It is the user's again: should they stop it now, nobody starts it.
          await note({ made });
          // Where this fails, finish() tries it again.
          await maintenance.off(service).catch(() => {});
          return { started: await this.seenRunning(service) };
        } catch (err) {
          if (undo) await journal.change((j) => Object.assign(j.restores[service], { run: true, back: true }));
          throw err;
        } finally {
          if (!(await this.finish(service, before?.configuration))) void this.finishLater(service);
        }
      }),
    );
  }

  /** The archive's tar. What is damaged in it ends the stream with an error. */
  private unpacked(kept: BackupKept): AsyncIterable<Uint8Array> {
    return pipeline(Readable.from(this.d.store.read(kept)), createGunzip(), () => {});
  }

  /**
   * Waits until the service stopped and no process works in its folder any
   * more: CloudNet's word alone is not enough to touch it. Told on its own
   * console to stop, once per run of it; should that not do, CloudNet ends
   * it. Fails once the time is over, with nothing changed.
   */
  private async stopped(service: string): Promise<void> {
    const { control, files } = this.d;
    const { stopMs, forceMs, lookMs } = this.timing;
    const from = Date.now();
    let told = "";
    while (Date.now() - from < stopMs + forceMs) {
      if (this.d.signal?.aborted) throw new Error("The runner stops");
      // No answer is no news: it is asked again.
      const facts = await control.facts(service).catch(() => undefined);
      if (facts?.running) {
        const run = `${facts.uniqueId} ${facts.connectedAt}`;
        if (facts.stopWord === null || Date.now() - from >= stopMs) await control.force(service).catch(() => {});
        else if (told !== run) await control.command(service, facts.stopWord).then(() => (told = run), () => {});
      } else if (facts !== undefined && (await files.working(service)) === 0) {
        return;
      }
      await pause(lookMs, this.d.signal);
    }
    throw new HostError("BACKUP_BUSY", "The service did not stop, so its files were left as they are");
  }

  /** Stops the service, and puts the unpacked folder in the place of its own. */
  private async putInPlace(service: string, backup: string): Promise<void> {
    for (let tries = 1; ; tries++) {
      await this.stopped(service);
      try {
        return await this.d.files.swap(service, backup);
      } catch (err) {
        // Somebody started it between the two: it is stopped again.
        if (tries >= START_RACES_MAX || !(err instanceof HostError && err.code === "BACKUP_BUSY")) throw err;
      }
    }
  }

  /** Has the service run in the folder that is in place now. */
  private async startAgain(service: string, again: Again): Promise<void> {
    const { control, files, log } = this.d;
    const facts = await control.facts(service);
    if (!facts) {
      // It went with its stop (autoDeleteOnStop).
      if (!again.made) throw new Error("The service is gone, and it is not known how to make it again");
      // Here, where its folder is, whatever CloudNet calls this node by now.
      const made = { ...again.made, node: await control.ownNode() };
      if (!(await control.createAgain(service, made, again.configuration))) {
        log(`${service} is not started again: CloudNet has its game mode ${made.task} no more.`);
        return;
      }
    } else if (facts.running) {
      // Somebody was faster. In the folder that is in place: well done.
      if ((await files.working(service)) > 0) return;
      await this.stopped(service);
    }
    await control.start(service);
  }

  /** CloudNet takes a start whether or not it has the memory for it: so a look whether it runs. */
  private async seenRunning(service: string): Promise<boolean> {
    const until = Date.now() + this.timing.startMs;
    for (;;) {
      const facts = await this.d.control.facts(service).catch(() => null);
      if (facts?.running) return true;
      if (Date.now() >= until) return false;
      await pause(Math.min(2000, this.timing.startMs), this.d.signal);
    }
  }

  async remove(backup: string): Promise<void> {
    if ([...this.running.values()].some((job) => job.backup === backup)) {
      throw new HostError("BACKUP_BUSY", "This backup is being made or restored");
    }
    await this.d.store.remove(backup);
  }

  /** After the runner started: saving on again, and restores that were cut short brought to their end. */
  recover(): void {
    this.d.saving.recover();
    for (const service of Object.keys(this.d.journal.now.restores)) void this.finishLater(service, true);
  }

  /**
   * Ends the restore noted for `service`: the folder in its place is a whole
   * one, the one from before or the backup's, the other is removed, and the
   * service runs if it did before. False: to be tried again.
   */
  private async finish(service: string, configuration: Record<string, unknown> | null = null): Promise<boolean> {
    const { files, journal, log, maintenance } = this.d;
    const noted = journal.now.restores[service];
    if (!noted) return true;
    try {
      if (noted.back) {
        await this.stopped(service);
        await files.swapBack(service, noted.backup);
      }
      await files.settle(service, noted.backup);
      if (noted.run) await this.startAgain(service, { made: noted.made, configuration });
      await maintenance.off(service);
      await journal.change((j) => {
        delete j.restores[service];
      });
      return true;
    } catch (err) {
      log(`The restore of ${service} is not brought to its end yet, it is tried again: ${said(err)}`);
      return false;
    }
  }

  private async finishLater(service: string, atOnce = false): Promise<void> {
    if (this.finishing.has(service)) return;
    this.finishing.add(service);
    try {
      for (let tries = 0; !this.d.signal?.aborted; tries++) {
        if (tries > 0 || !atOnce) await pause(this.timing.retryMs[Math.min(tries, this.timing.retryMs.length - 1)], this.d.signal);
        if (this.d.signal?.aborted || (await this.finish(service))) return;
      }
    } finally {
      this.finishing.delete(service);
    }
  }

  /**
   * CloudNet's word on the service. Only a static one keeps a folder worth a
   * backup, and only one of this node: a cluster may run the service of this
   * name on another by now, with the folder here left from before.
   */
  private async staticFacts(service: string): Promise<ServiceFacts | null> {
    const facts = await this.d.control.facts(service);
    if (!facts) return null;
    if (!facts.static) throw new HostError("REFUSED", "Only a static service keeps its files");
    if (facts.node !== (await this.d.control.ownNode())) throw new HostError("REFUSED", "This service is on another node of the network now");
    return facts;
  }

  private async job<T>(what: BackupRunning, work: () => Promise<T>): Promise<T> {
    if (this.running.has(what.service) || this.finishing.has(what.service) || this.d.journal.now.restores[what.service]) {
      throw new HostError("BACKUP_BUSY", "A backup of this service is being made or restored");
    }
    if (this.running.size >= BACKUP_JOBS_MAX) {
      throw new HostError("BACKUP_BUSY", `The node makes or restores ${BACKUP_JOBS_MAX} backups already; try again when one is done`);
    }
    this.running.set(what.service, what);
    try {
      return await work();
    } finally {
      this.running.delete(what.service);
    }
  }
}
