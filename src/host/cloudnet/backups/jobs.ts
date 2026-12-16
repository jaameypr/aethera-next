import { createGunzip } from "node:zlib";
import { pipeline, Readable } from "node:stream";
import { errorCode, HostError } from "../../errors";
import {
  BACKUP_BYTES_MAX,
  BACKUP_ENTRIES_MAX,
  BACKUP_JOBS_MAX,
  RESTORES_LEFT_MAX,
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
import { archiveChanged, PER_ENTRY_BYTES, type BackupStore } from "./store";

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
 *
 * Every restore ends in two parts (finish). First the service gets the one
 * folder that is its: that is tried for as long as it takes, and no file of
 * the service is changed before. Then it is started, and its game mode's
 * maintenance ended: that is tried for hours, and then given up on, with
 * what is left to do said in the list of backups (RestoreLeft). What lies
 * next to the folder is removed last, and nothing waits for that.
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
  /** So many tries to start the service and to end the maintenance: with the pauses above, about three hours. */
  giveUpAfter: number;
}

/**
 * A try CloudNet did not answer counts a tenth: its owner may have stopped
 * it for the night, and that is no reason to leave a service down. It does
 * count, as a call that always hangs says the same.
 */
const REFUSED_COUNTS = 10;

const TIMING: JobTiming = {
  stopMs: 4 * 60_000,
  forceMs: 2 * 60_000,
  lookMs: 1000,
  startMs: 20_000,
  retryMs: [5_000, 15_000, 60_000, 5 * 60_000],
  giveUpAfter: 40,
};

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
  /** How many changes to a service's files are under way. */
  private readonly changing = new Map<string, number>();
  /** What was last said about a restore that does not come to its end. */
  private readonly troubles = new Map<string, string>();
  private readonly timing: JobTiming;

  constructor(
    private readonly d: {
      store: BackupStore;
      journal: BackupJournal;
      control: Pick<ServiceControl, "facts" | "ownNode" | "command" | "force" | "start" | "createAgain">;
      files: Pick<FilesClient, "measure" | "free" | "pack" | "unpack" | "swap" | "swapBack" | "settle" | "clear" | "working">;
      saving: Pick<Saving, "off" | "on" | "recover">;
      maintenance: Pick<Maintenance, "on" | "off" | "forget">;
      log: (line: string) => void;
      signal?: AbortSignal;
      timing?: Partial<JobTiming>;
    },
  ) {
    this.timing = { ...TIMING, ...d.timing };
  }

  /**
   * A backup is made or restored now: the runner is not to be replaced. A
   * restore that is only still tried to be ended does not count: it is in
   * the journal, and goes on with the next runner.
   */
  get busy(): boolean {
    return this.running.size > 0;
  }

  /**
   * A change to the files of a service. Refused while its folder is being
   * replaced: what is written then would be lost. And no restore begins
   * until `work` is done, for the same reason.
   */
  async change<T>(service: string, work: () => Promise<T>): Promise<T> {
    const noted = this.d.journal.now.restores[service];
    if (this.running.get(service)?.work === "restore" || (noted && !noted.settled)) {
      throw new HostError("BACKUP_BUSY", "A backup of this service is being restored, so its files are not changed now");
    }
    this.changing.set(service, (this.changing.get(service) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = this.changing.get(service)! - 1;
      if (left > 0) this.changing.set(service, left);
      else this.changing.delete(service);
    }
  }

  async list(): Promise<BackupList> {
    const running = [...this.running.values()];
    const { restores, left } = this.d.journal.now;
    for (const [service, { backup }] of Object.entries(restores)) {
      if (!this.running.has(service)) running.push({ backup, service, work: "restore" });
    }
    return { backups: await this.d.store.list(), running: running.slice(0, 16), left: Object.values(left) };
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
        const { bytes, close } = await files.pack(service, [], true);
        try {
          return await store.keep({ backup, service, saved: () => this.savedAfter(service, before, saved) }, bytes);
        } finally {
          close();
        }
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
        if (this.changing.has(service)) throw new HostError("FILES_CHANGING", "A file of this service is being changed: restore the backup once that is done");
        const { files, journal, maintenance } = this.d;
        await this.staticFacts(service);
        const free = await files.free(service);
        const size = kept.bytes + kept.entries * PER_ENTRY_BYTES;
        if (size + receiveMargin(size) > free) {
          throw new HostError("NO_DISK_ROOM", "The node's disk has not enough free space to restore this backup");
        }
        const note = (more: Partial<RestoreNoted>) =>
          journal.change((j) => {
            delete j.left[service];
            j.restores[service] = { backup, made: null, run: false, back: false, settled: false, tries: 0, ...more };
          });
        let before: ServiceFacts | null = null;
        let undo = false;
        // From here on something lies next to the service's folder that must go again.
        await note({});
        try {
          const archive = this.unpacked(kept);
          try {
            await files.unpack(service, backup, { entries: kept.entries, bytes: kept.bytes }, archive);
          } catch (err) {
            // gzip may find the damage before the checksum does.
            throw String(errorCode(err)).startsWith("Z_") ? archiveChanged() : err;
          } finally {
            // Also where nobody read it: the archive would stay open.
            archive.destroy();
          }
          before = await this.staticFacts(service);
          if (!before?.running) {
            await this.putInPlace(service, backup);
            return { started: false };
          }
          const made = { task: before.task, number: before.number, node: before.node };
          await journal.keepConfiguration(backup, before.configuration);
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
          if (!(await this.finish(service))) void this.finishLater(service);
        }
      }),
    );
  }

  /** The archive's tar. What is damaged in it ends the stream with an error. */
  private unpacked(kept: BackupKept): Readable {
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
    void this.clear();
  }

  /** Ends the restore noted for `service`, as the comment at the top says. False: to be tried again. */
  private async finish(service: string): Promise<boolean> {
    const { journal } = this.d;
    const noted = journal.now.restores[service];
    if (!noted) return true;
    if (noted.settled) return this.finishRest(service, noted);
    try {
      if (noted.back) {
        await this.stopped(service);
        await this.d.files.swapBack(service, noted.backup);
      }
      await this.settle(service, noted.backup);
      await journal.change((j) => Object.assign(j.restores[service], { back: false, settled: true }));
    } catch (err) {
      this.trouble(service, err);
      return false;
    }
    const over = await this.finishRest(service, noted);
    void this.clear();
    return over;
  }

  /** The service runs if it did before, and its game mode's maintenance ends. Each for itself: one that fails keeps no other from it. */
  private async finishRest(service: string, { backup, made, tries: before }: RestoreNoted): Promise<boolean> {
    const { journal, log, maintenance } = this.d;
    const note = (more: Partial<RestoreNoted>) => journal.change((j) => Object.assign(j.restores[service], more));
    let failed: unknown = null;
    const tried = async (work: () => Promise<void>): Promise<boolean> => {
      try {
        await work();
        return true;
      } catch (err) {
        failed ??= err;
        return false;
      }
    };
    const started = await tried(async () => {
      if (!journal.now.restores[service].run) return;
      await this.startAgain(service, { made, configuration: await journal.configurationOf(backup) });
      await note({ run: false });
    });
    const ended = await tried(() => maintenance.off(service));
    const over = started && ended;
    if (!over) {
      const tries = before + (errorCode(failed) === "CLOUDNET_UNREACHABLE" ? 1 : REFUSED_COUNTS);
      if (tries < this.timing.giveUpAfter * REFUSED_COUNTS) {
        this.trouble(service, failed);
        await tried(() => note({ tries }));
        return false;
      }
    }
    if (
      !(await tried(async () => {
        const left = over ? null : { backup, service, start: !started, maintenance: await maintenance.forget(service) };
        await journal.change((j) => {
          delete j.restores[service];
          if (!left || (!left.start && left.maintenance === null)) return;
          j.left[service] = left;
          for (const old of Object.keys(j.left).slice(0, -RESTORES_LEFT_MAX)) delete j.left[old];
        });
      }))
    ) {
      this.trouble(service, failed);
      return false;
    }
    if (!over) log(`The files of ${service} are in place, but the rest of its restore is given up on: ${said(failed)}`);
    this.troubles.delete(service);
    await journal.dropConfiguration(backup);
    return true;
  }

  /** The service has its folder again; a server that was started in a wrong one is stopped for it, and runs after it. */
  private async settle(service: string, backup: string): Promise<void> {
    const { files, journal } = this.d;
    try {
      await files.settle(service, backup);
    } catch (err) {
      if (errorCode(err) !== "BACKUP_BUSY") throw err;
      await journal.change((j) => Object.assign(j.restores[service], { run: true }));
      await this.stopped(service);
      await files.settle(service, backup);
    }
  }

  /** Said once, and again only when it is something else. */
  private trouble(service: string, err: unknown): void {
    const message = said(err);
    if (this.troubles.get(service) === message) return;
    this.troubles.set(service, message);
    this.d.log(`The restore of ${service} is not brought to its end yet, it is tried again: ${message}`);
  }

  /** What restores set aside is of no use to anybody: gone as soon as it goes, and nothing waits for it. */
  private async clear(): Promise<void> {
    await this.d.files.clear().catch((err: unknown) => {
      // A node from before it kept backups has nothing to clear.
      if (errorCode(err) !== "FILES_HELPER_MISSING" && !this.d.signal?.aborted) this.d.log(`Folders a restore left could not be removed, they are tried again after the next: ${said(err)}`);
    });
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
