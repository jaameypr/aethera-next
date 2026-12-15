import { open, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { writeWhole } from "../../local/write-whole";
import { isBackupId, isServiceName, RESTORES_LEFT_MAX, type RestoreLeft } from "../../protocol/cloudnet-files";
import type { ServiceMade } from "./control";

/**
 * What must be made good should the runner stop in the middle of it: for
 * which services saving is off, which restores are under way, and which game
 * modes are in maintenance for one. One small
 * file next to the backups, written whole before the step it is about, so
 * the next start of the runner knows what was going on.
 *
 * The configuration of a service that goes with its stop is kept in a file
 * of its own, as only that one may hold a secret (a variable, a Java
 * option): 0600 in the runner's folder (0700), where neither CloudNet nor a
 * plugin reads it, from before the stop until the restore is over. The
 * runner can ask CloudNet for the same at any time. It is never logged and
 * never part of an answer.
 */

const FILE = "under-way.json";
const CONFIGURATION = ".service.json";
const MAX_BYTES = 1024 * 1024;

export interface RestoreNoted {
  backup: string;
  /** What it takes to have CloudNet make the service again should it be gone. */
  made: ServiceMade | null;
  /** The service ran before, so it is to run again. */
  run: boolean;
  /** The restore failed after the folders were swapped: the one from before goes back. */
  back: boolean;
  /** The service's folder is the one it is to have: what is left to do touches no file. */
  settled: boolean;
  /** What the tries to do that in vain have come to (jobs.ts, REFUSED_COUNTS). */
  tries: number;
}

export interface JournalState {
  saving: Record<string, { uniqueId: string; since: number }>;
  restores: Record<string, RestoreNoted>;
  /** Game modes the runner switched to maintenance, with the services it did so for. */
  maintenance: Record<string, string[]>;
  /** What was given up on, by service. */
  left: Record<string, RestoreLeft>;
}

const empty = (): JournalState => ({ saving: {}, restores: {}, maintenance: {}, left: {} });

function parse(text: string): JournalState {
  const state = empty();
  const read = JSON.parse(text) as Partial<JournalState> | null;
  for (const [service, one] of Object.entries(read?.saving ?? {})) {
    if (isServiceName(service) && typeof one?.uniqueId === "string" && typeof one.since === "number") {
      state.saving[service] = { uniqueId: one.uniqueId, since: one.since };
    }
  }
  for (const [service, one] of Object.entries(read?.restores ?? {})) {
    if (isServiceName(service) && isBackupId(one?.backup)) {
      state.restores[service] = {
        backup: one.backup,
        made: madeOf(one.made),
        run: one.run === true,
        back: one.back === true,
        settled: one.settled === true,
        tries: Number.isSafeInteger(one.tries) && one.tries > 0 ? one.tries : 0,
      };
    }
  }
  for (const [task, services] of Object.entries(read?.maintenance ?? {})) {
    if (Array.isArray(services)) state.maintenance[task] = services.filter(isServiceName);
  }
  for (const [service, one] of Object.entries(read?.left ?? {}).slice(0, RESTORES_LEFT_MAX)) {
    if (isServiceName(service) && isBackupId(one?.backup)) {
      const maintenance = typeof one.maintenance === "string" ? one.maintenance : null;
      state.left[service] = { backup: one.backup, service, start: one.start === true, maintenance };
    }
  }
  return state;
}

function madeOf(value: unknown): ServiceMade | null {
  const made = value as Partial<ServiceMade> | null | undefined;
  return typeof made?.task === "string" && Number.isSafeInteger(made.number) && typeof made.node === "string"
    ? { task: made.task, number: made.number!, node: made.node }
    : null;
}

export class BackupJournal {
  private state = empty();
  private turn: Promise<void> = Promise.resolve();

  constructor(private readonly dir: string) {}

  /** What is noted now. Only `change` changes it. */
  get now(): Readonly<JournalState> {
    return this.state;
  }

  /** Reads what the runner before this one left. Nothing there is nothing under way. */
  async load(): Promise<void> {
    await this.read();
    const kept = new Set(Object.values(this.state.restores).map((one) => one.backup + CONFIGURATION));
    for (const name of await readdir(this.dir).catch(() => [] as string[])) {
      if (name.includes(CONFIGURATION) && !kept.has(name)) await unlink(path.join(this.dir, name)).catch(() => {});
    }
  }

  private async read(): Promise<void> {
    let file;
    try {
      file = await open(path.join(this.dir, FILE), "r");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    try {
      if ((await file.stat()).size > MAX_BYTES) throw new Error("The journal of the backups is too large");
      this.state = parse(await file.readFile("utf-8"));
    } finally {
      await file.close();
    }
  }

  /** Until the restore of `backup` is over; see above for who can read it. */
  async keepConfiguration(backup: string, configuration: Record<string, unknown>): Promise<void> {
    await writeWhole(this.dir, backup + CONFIGURATION, JSON.stringify(configuration));
  }

  /** null where none was kept, or it cannot be read: CloudNet then makes the service from its game mode. */
  async configurationOf(backup: string): Promise<Record<string, unknown> | null> {
    try {
      return JSON.parse(await readFile(path.join(this.dir, backup + CONFIGURATION), "utf-8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  async dropConfiguration(backup: string): Promise<void> {
    await unlink(path.join(this.dir, backup + CONFIGURATION)).catch(() => {});
  }

  /** On disk once this returns; not changed at all when it fails. */
  change(work: (state: JournalState) => void): Promise<void> {
    const run = this.turn.then(async () => {
      const next = structuredClone(this.state);
      work(next);
      await writeWhole(this.dir, FILE, JSON.stringify(next));
      this.state = next;
    });
    this.turn = run.catch(() => {});
    return run;
  }
}
