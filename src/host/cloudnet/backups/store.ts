import { createHash } from "node:crypto";
import { mkdir, open, readdir, rename, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../../errors";
import { receiveMargin } from "../../limits";
import { syncFolder, writeWhole } from "../../local/write-whole";
import {
  BACKUP_BYTES_MAX,
  BACKUP_ENTRIES_MAX,
  BACKUPS_PER_NODE_MAX,
  isBackupId,
  parseBackupKept,
  type BackupKept,
  type SaveState,
} from "../../protocol/cloudnet-files";
import { gzipped } from "../files/handlers";
import { NO_SINK, readTar, type TarLimits } from "../files/tar";

/**
 * The backups on the node: <id>.tar.gz and, once that is whole and on disk,
 * <id>.json with what it is. An archive without its description is none.
 *
 * The folder is outside CloudNet's and the runner's alone (0700): neither
 * CloudNet nor a plugin reads or changes a backup. What goes into one is
 * still a plugin's word, so every archive is read through once while it is
 * written: one a restore would refuse is never called a backup.
 */

export const BACKUPS_DIR = "/var/lib/aethera/cloudnet-backups";
const META_MAX_BYTES = 4096;
/** How often the free space is looked at while an archive grows. */
const LOOK_EVERY_BYTES = 256 * 1024 * 1024;

/** Bytes a folder or an empty file takes on a disk, about. */
export const PER_ENTRY_BYTES = 4096;

export type BackupDone = Omit<BackupKept, "backup" | "service" | "createdAt">;

function asMissing(err: unknown): unknown {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "EROFS" || code === "EACCES" || code === "EPERM") {
    return new HostError(
      "FILES_HELPER_MISSING",
      "This node was installed before it kept backups: update it by hand with its install script",
    );
  }
  if (code === "ENOSPC" || code === "EDQUOT") return new HostError("NO_DISK_ROOM", "The node's disk is full");
  return err;
}

/** `source` as it passes, with a reader that checks it: the first that fails ends both. */
async function* readAlong(source: AsyncIterable<Uint8Array>, check: (copy: AsyncIterable<Uint8Array>) => Promise<unknown>) {
  let waiting: ((piece: Uint8Array | null) => void) | null = null;
  let wanted: (() => void) | null = null;
  let closed = false;
  const copy: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        new Promise((resolve) => {
          if (closed) return resolve({ done: true, value: undefined });
          waiting = (piece) => resolve(piece ? { done: false, value: piece } : { done: true, value: undefined });
          wanted?.();
        }),
      return: async () => ({ done: true, value: undefined }),
    }),
  };
  const checking = check(copy);
  checking.catch(() => {});
  /** The reader's next want, or its end. */
  const ready = () => (waiting ? Promise.resolve() : Promise.race([new Promise<void>((resolve) => (wanted = resolve)), checking]));
  const give = (piece: Uint8Array | null) => {
    const take = waiting;
    waiting = null;
    take?.(piece);
  };
  try {
    for await (const piece of source) {
      await ready();
      give(piece);
      yield piece;
    }
    await ready();
  } finally {
    closed = true;
    give(null);
  }
  await checking;
}

/** The user is told not to use it: trying again brings nothing. */
export const archiveChanged = () => new HostError("BACKUP_CHANGED", "The backup's archive is damaged: it is not the one that was made");

export class BackupStore {
  /** Backups being read, with how many read each. */
  private readonly used = new Map<string, number>();

  constructor(private readonly dir: string) {}

  private file(backup: string, ending: ".tar.gz" | ".json" | ".part"): string {
    if (!isBackupId(backup)) throw new HostError("REFUSED", "Not a backup's id");
    return path.join(this.dir, `${backup}${ending}`);
  }

  /** What a runner that was stopped in the middle left: parts, and archives without a description. */
  async clean(): Promise<void> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    for (const name of names) {
      const [id, ...ending] = name.split(".");
      const left = ending.join(".") === "part" || (ending.join(".") === "tar.gz" && !names.includes(`${id}.json`));
      if (isBackupId(id) && left) await unlink(path.join(this.dir, name)).catch(() => {});
    }
  }

  async meta(backup: string): Promise<BackupKept> {
    const gone = new HostError("NOT_FOUND", "This backup is not on the node any more");
    let file;
    try {
      file = await open(this.file(backup, ".json"), "r");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw gone;
      throw err;
    }
    try {
      if ((await file.stat()).size > META_MAX_BYTES) throw new Error("Not a backup's description");
      const kept = parseBackupKept(JSON.parse(await file.readFile("utf-8")));
      if (kept.backup !== backup) throw new Error("Not this backup's description");
      return kept;
    } finally {
      await file.close();
    }
  }

  async list(): Promise<BackupKept[]> {
    const names = await readdir(this.dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [] as string[];
      throw asMissing(err);
    });
    const kept: BackupKept[] = [];
    for (const name of names) {
      const id = name.slice(0, -".json".length);
      if (!name.endsWith(".json") || !isBackupId(id) || !names.includes(`${id}.tar.gz`)) continue;
      // One that cannot be read is not listed: the panel then says that it is missing.
      const one = await this.meta(id).catch(() => null);
      if (one) kept.push(one);
      if (kept.length >= BACKUPS_PER_NODE_MAX) break;
    }
    return kept;
  }

  private async free(): Promise<number> {
    const fs = await statfs(this.dir);
    return Number(fs.bavail) * Number(fs.bsize);
  }

  /** Refuses a backup there is no room for: of `sum` as it is, as world files get hardly smaller. */
  async assertRoom(sum: TarLimits): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const size = sum.bytes + sum.entries * 64;
      if (size + receiveMargin(size) > (await this.free())) {
        throw new HostError("NO_DISK_ROOM", "The node's disk has not enough free space for this backup");
      }
    } catch (err) {
      throw asMissing(err);
    }
    if ((await this.list()).length >= BACKUPS_PER_NODE_MAX) {
      throw new HostError("REFUSED", `This node keeps ${BACKUPS_PER_NODE_MAX} backups already: delete some first`);
    }
  }

  /**
   * Keeps what `tar` gives as the backup `backup`. Whole and on disk once
   * this returns; nothing of it stays when it fails. `saved` is asked once
   * every file was read: only then is it known how the world was. What
   * `tar` holds open is the caller's to close: it may not even be begun here.
   */
  async keep(
    of: { backup: string; service: string; saved: () => Promise<SaveState> },
    tar: AsyncGenerator<Uint8Array, Record<string, unknown>>,
  ): Promise<BackupDone> {
    const part = this.file(of.backup, ".part");
    if ((await this.list()).some((one) => one.backup === of.backup)) {
      throw new HostError("REFUSED", "There is a backup of this id already");
    }
    const told = { skipped: 0, cut: 0 };
    let sum: TarLimits = { entries: 0, bytes: 0 };
    // The generator's last word is lost to a for-await: taken here.
    let saved: SaveState = "unconfirmed";
    const source = (async function* () {
      const end = yield* tar;
      saved = await of.saved();
      for (const name of ["skipped", "cut"] as const) {
        const count = end[name];
        if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) told[name] = count;
      }
    })();
    const checked = readAlong(source, async (copy) => {
      sum = await readTar(copy, { entries: BACKUP_ENTRIES_MAX, bytes: BACKUP_BYTES_MAX }, NO_SINK);
    });
    try {
      await unlink(part).catch(() => {});
      const file = await open(part, "wx", 0o600);
      const hash = createHash("sha256");
      let size = 0;
      let looked = 0;
      try {
        for await (const piece of gzipped(checked)) {
          hash.update(piece);
          for (let at = 0; at < piece.byteLength; ) at += (await file.write(piece, at)).bytesWritten;
          size += piece.byteLength;
          if (size - looked >= LOOK_EVERY_BYTES) {
            looked = size;
            if ((await this.free()) < receiveMargin(0)) throw new HostError("NO_DISK_ROOM", "The node's disk is nearly full");
          }
        }
        await file.sync();
      } finally {
        await file.close();
      }
      const done: BackupDone = { size, sha256: hash.digest("hex"), ...sum, ...told, saved };
      await rename(part, this.file(of.backup, ".tar.gz"));
      await syncFolder(this.dir);
      const kept: BackupKept = { ...done, backup: of.backup, service: of.service, createdAt: Date.now() };
      await writeWhole(this.dir, `${of.backup}.json`, JSON.stringify(kept));
      return done;
    } catch (err) {
      await unlink(part).catch(() => {});
      await unlink(this.file(of.backup, ".tar.gz")).catch(() => {});
      throw asMissing(err);
    }
  }

  /** While `work` runs, the backup is not removed. */
  async using<T>(backup: string, work: (kept: BackupKept) => Promise<T>): Promise<T> {
    this.used.set(backup, (this.used.get(backup) ?? 0) + 1);
    try {
      return await work(await this.meta(backup));
    } finally {
      const left = this.used.get(backup)! - 1;
      if (left > 0) this.used.set(backup, left);
      else this.used.delete(backup);
    }
  }

  /**
   * The archive's bytes. They end with an error, before the last of them
   * was taken for the end, when they are not the ones that were kept.
   */
  async *read(kept: BackupKept): AsyncGenerator<Buffer> {
    const file = await open(this.file(kept.backup, ".tar.gz"), "r").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new HostError("NOT_FOUND", "This backup is not on the node any more");
      throw err;
    });
    const hash = createHash("sha256");
    try {
      for (let at = 0; ; ) {
        const buffer = Buffer.allocUnsafe(256 * 1024);
        const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, at);
        if (bytesRead === 0) {
          if (at !== kept.size || hash.digest("hex") !== kept.sha256) throw archiveChanged();
          return;
        }
        at += bytesRead;
        const piece = buffer.subarray(0, bytesRead);
        hash.update(piece);
        yield piece;
      }
    } finally {
      await file.close();
    }
  }

  /** Gone is gone: a backup that is not there is no failure. One that is being read stays. */
  async remove(backup: string): Promise<void> {
    if (this.used.has(backup)) throw new HostError("BACKUP_BUSY", "This backup is being restored or downloaded");
    for (const ending of [".json", ".tar.gz"] as const) {
      await unlink(this.file(backup, ending)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw asMissing(err);
      });
    }
    await syncFolder(this.dir);
  }
}
