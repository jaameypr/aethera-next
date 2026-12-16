import { createHash, randomBytes } from "node:crypto";
import { readdir, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { HostError } from "../../errors";
import {
  clearInside,
  ensureFolderInside,
  holdFolderInside,
  listDetailedInside,
  lookInside,
  moveInside,
  NotAPlainFileError,
  openInside,
  removeInside,
  replaceFileInside,
  type HeldFolder,
} from "../../local/contained-file";
import {
  BACKUP_BYTES_MAX,
  BACKUP_ENTRIES_MAX,
  FILE_DEPTH_MAX,
  FOLDER_LIST_MAX,
  isFileName,
  isLeftOutOfBackup,
  isOwnName,
  KEPT_AT_RESTORE,
  LINK_PATH_MAX,
  LINKS_NAMED_MAX,
  NO_FILE_VERSION,
  type FolderList,
  type LinksFound,
  type TemplateAt,
} from "../../protocol/cloudnet-files";
import { READ_TEXT_MAX } from "./request";
import { fetchesAnew } from "./server-kind";
import { packFolder, unpackInto, type Packed, type TarLimits } from "./tar";

/**
 * The file work of the files helper: on the folder of one static service,
 * <CloudNet's folder>/local/services/<name>, and the two folders of a
 * restore next to it.
 *
 * All of it runs as `cloudnet`, the user of CloudNet and its plugins. So
 * whatever a plugin tricks it into, it could do by itself: this is what
 * makes the work safe for the rest of the node. What is guarded here is who
 * asks: someone who may see one service's files is not to be shown another
 * file through a link a plugin (or they themselves) put there. So the walk
 * goes from CloudNet's folder (its path is root's) down one folder at a
 * time, never through a link, `local` and `services` included
 * (contained-file.ts).
 */

const SERVICES = ["local", "services"];
/** CloudNet's template storage `local`. */
const TEMPLATES = ["local", "templates"];
const LINK_TEXT = "This is a link, or lies behind one, or is no plain file: the panel does not follow it";

/** The folders of a restore of `backup`, next to the services: no service's name starts with a dot. */
export const restoreFolder = (backup: string) => `.aethera-restore-${backup}`;
export const oldFolder = (backup: string) => `.aethera-old-${backup}`;
/**
 * In front of the name of a folder that is nobody's any more: only still to
 * be removed. Set aside under such a name first, in one step, so that the
 * two names above never stand for a folder that is half removed.
 */
const SET_ASIDE = ".aethera-left-";

export interface Measured {
  entries: number;
  bytes: number;
}

/** A file system error as one for the user: what it is, without a path of the node. */
export function plainError(err: unknown): unknown {
  if (err instanceof NotAPlainFileError) return new HostError("LINK_REFUSED", LINK_TEXT);
  switch ((err as NodeJS.ErrnoException | null)?.code) {
    case "ENOENT":
      return new HostError("NOT_FOUND", "There is no such file or folder");
    case "ENOTDIR":
      return new HostError("NOT_FOUND", "There is no such folder");
    case "EEXIST":
    case "ENOTEMPTY":
      return new HostError("FILE_EXISTS", "Something has this name already");
    case "ENOSPC":
    case "EDQUOT":
      return new HostError("NO_DISK_ROOM", "The node's disk is full");
    case "EACCES":
    case "EPERM":
      return new Error("CloudNet's user may not do this on the node: the file belongs to somebody else");
    default:
      return err;
  }
}

const said = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A path as one plain line that can be shown, cut where it is long. */
function shownPath(parts: string[]): string {
  const plain = parts.join("/").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");
  return plain.length <= LINK_PATH_MAX ? plain : `${plain.slice(0, LINK_PATH_MAX - 1)}…`;
}

export class ServiceFiles {
  constructor(
    /** CloudNet's folder: /opt/cloudnet. Only root can put another one in its place. */
    private readonly root: string,
  ) {}

  private at(service: string, parts: string[] = []): string[] {
    return [...SERVICES, service, ...parts];
  }

  /** Nothing is made for a service without a folder: it is none of this node's, or not static. */
  private async need(service: string): Promise<void> {
    const seen = await lookInside(this.root, this.at(service));
    if (seen?.kind !== "folder") throw new HostError("NOT_FOUND", "This service keeps no files on this node");
  }

  private async hold(segments: string[]): Promise<HeldFolder> {
    const folder = await holdFolderInside(this.root, segments);
    if (!folder) throw new HostError("NOT_FOUND", "There is no such folder");
    return folder;
  }

  async list(service: string, parts: string[]): Promise<FolderList> {
    await this.need(service);
    const wanted = ({ name }: { name: string }) => isFileName(name) && !isOwnName(name, parts.length);
    const entries = await listDetailedInside(this.root, this.at(service, parts), wanted, FOLDER_LIST_MAX + 1);
    if (!entries) throw new HostError("NOT_FOUND", "There is no such folder");
    return {
      entries: entries
        .slice(0, FOLDER_LIST_MAX)
        .map(({ name, kind, size, modifiedAt }) => ({ name, kind, size, modifiedAt: Math.max(0, Math.floor(modifiedAt)) })),
      truncated: entries.length > FOLDER_LIST_MAX,
    };
  }

  /** The file's size, and its bytes: never more than that, whatever it grows to. */
  async read(
    service: string,
    parts: string[],
    text: boolean,
  ): Promise<{ size: number; bytes: AsyncGenerator<Buffer>; close: () => Promise<void> }> {
    await this.need(service);
    const opened = await openInside(this.root, this.at(service, parts), "read");
    if (!opened) throw new HostError("NOT_FOUND", "There is no such file");
    const { handle, size } = opened;
    if (text && size > READ_TEXT_MAX) {
      await handle.close();
      throw new HostError("TOO_LARGE", `The file is larger than ${READ_TEXT_MAX / 1024 / 1024} MB and cannot be opened in the editor`);
    }
    return {
      size,
      close: () => handle.close(),
      bytes: (async function* () {
        for (let at = 0; at < size; ) {
          const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, size - at));
          const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, at);
          if (bytesRead === 0) throw new Error("The file was cut short while it was read; try again");
          at += bytesRead;
          yield buffer.subarray(0, bytesRead);
        }
      })(),
    };
  }

  /** The version of a text file, NO_FILE_VERSION where there is none; null for one no editor has read. */
  private async version(service: string, parts: string[]): Promise<string | null> {
    if (!(await lookInside(this.root, this.at(service, parts)))) return NO_FILE_VERSION;
    const { size, bytes, close } = await this.read(service, parts, false);
    const hash = createHash("sha256");
    try {
      if (size > READ_TEXT_MAX) return null;
      for await (const part of bytes) hash.update(part);
    } finally {
      await close();
    }
    return hash.digest("hex");
  }

  /**
   * The whole file, in one step: the one before stays until all of `data` is
   * there. With `seen`, only over the version of that name. The plugin that
   * owns the file may still write it between the look and the step: this
   * keeps two users apart, not the panel and the server.
   */
  async write(service: string, parts: string[], data: AsyncIterable<Buffer>, seen?: string): Promise<void> {
    await this.need(service);
    if (seen !== undefined && (await this.version(service, parts)) !== seen) {
      throw new HostError("FILE_CHANGED", "The file was changed since it was opened");
    }
    await replaceFileInside(this.root, this.at(service, parts), Readable.from(data));
  }

  async mkdir(service: string, parts: string[]): Promise<void> {
    await this.need(service);
    if (await lookInside(this.root, this.at(service, parts))) {
      throw new HostError("FILE_EXISTS", "Something has this name already");
    }
    await ensureFolderInside(this.root, this.at(service, parts));
  }

  async rename(service: string, from: string[], to: string[]): Promise<void> {
    await this.need(service);
    if (!(await lookInside(this.root, this.at(service, from)))) throw new HostError("NOT_FOUND", "There is no such file or folder");
    // rename() replaces a file without a word.
    if (await lookInside(this.root, this.at(service, to))) throw new HostError("FILE_EXISTS", "Something has this name already");
    await moveInside(this.root, this.at(service, from), this.at(service, to));
  }

  async remove(service: string, parts: string[]): Promise<void> {
    await this.need(service);
    const seen = await lookInside(this.root, this.at(service, parts));
    if (!seen) throw new HostError("NOT_FOUND", "There is no such file or folder");
    try {
      await removeInside(this.root, this.at(service, parts));
    } catch (err) {
      if (seen.kind !== "folder") throw err;
      // It went entry by entry up to there: nobody may read this as "nothing happened".
      const why = err instanceof NotAPlainFileError ? "something writes in it all the time" : said(plainError(err));
      throw new HostError("NOT_ALL_REMOVED", `The folder could not be removed whole, and part of it may be gone: ${why}`);
    }
  }

  /** What a backup of the service would hold. */
  async measure(service: string): Promise<Measured> {
    await this.need(service);
    const sum = { entries: 0, bytes: 0 };
    let anew = false;
    const count = async (folder: HeldFolder, depth: number): Promise<void> => {
      for (const { name } of await folder.names()) {
        if (isLeftOutOfBackup(name, depth, anew)) continue;
        const stats = await folder.look(name);
        if (stats?.isFile()) {
          sum.entries++;
          sum.bytes += stats.size;
        } else if (stats?.isDirectory()) {
          sum.entries++;
          if (depth >= FILE_DEPTH_MAX) throw new HostError("TOO_LARGE", "The folder is nested too deeply");
          const child = await folder.enter(name).catch((err: unknown) => {
            if (err instanceof NotAPlainFileError) return null;
            throw err;
          });
          try {
            if (child) await count(child, depth + 1);
          } finally {
            await child?.close();
          }
        }
      }
    };
    const folder = await this.hold(this.at(service));
    try {
      anew = await fetchesAnew(folder);
      await count(folder, 0);
    } finally {
      await folder.close();
    }
    return sum;
  }

  /** What the disk of the service's folder has free. The folder itself is not looked into: a restore may be what is to mend it. */
  async free(service: string): Promise<number> {
    await this.need(service);
    const fs = await statfs(path.join(this.root, ...SERVICES));
    return Number(fs.bavail) * Number(fs.bsize);
  }

  /**
   * How many of CloudNet's processes have the service's folder as the one
   * they work in: its server, until it is really gone. CloudNet says that a
   * service is stopped when it told it to; a server still writing its world
   * would write into what a restore puts in its place. Compared by what the
   * folder is, not by its name. None where there is no folder: the node went
   * down in the middle of a swap.
   */
  async working(service: string): Promise<number> {
    if ((await lookInside(this.root, this.at(service)))?.kind !== "folder") return 0;
    const own = await stat(path.join(this.root, ...this.at(service)), { bigint: true });
    let pids: string[];
    try {
      pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
    } catch {
      return 0; // no Linux: a development machine
    }
    let count = 0;
    for (const pid of pids) {
      // Only the processes of this user say so: the service runs as it, too.
      const cwd = await stat(`/proc/${pid}/cwd`, { bigint: true }).catch(() => null);
      if (cwd && cwd.ino === own.ino && cwd.dev === own.dev) count++;
    }
    return count;
  }

  async pack(service: string, parts: string[], backup: boolean): Promise<AsyncGenerator<Buffer, Packed>> {
    await this.need(service);
    const folder = await this.hold(this.at(service, parts));
    return (async function* () {
      try {
        const limits = { entries: BACKUP_ENTRIES_MAX, bytes: BACKUP_BYTES_MAX };
        const anew = backup && (await fetchesAnew(folder));
        return yield* packFolder(folder, limits, (name, depth) =>
          backup ? isLeftOutOfBackup(name, depth, anew) : isOwnName(name, parts.length + depth),
        );
      } finally {
        await folder.close();
      }
    })();
  }

  /** Unpacks next to the service's folder, which keeps running on its own until the swap. */
  async unpack(service: string, backup: string, data: AsyncIterable<Buffer>, limits: TarLimits): Promise<TarLimits> {
    await this.need(service);
    const beside = [...SERVICES, restoreFolder(backup)];
    await this.settle(service, backup);
    await ensureFolderInside(this.root, beside);
    const folder = await this.hold(beside);
    try {
      return await unpackInto(folder, data, limits);
    } finally {
      await folder.close();
    }
  }

  /** The unpacked folder takes the service's place; the one before stays next to it until settle. */
  async swap(service: string, backup: string): Promise<void> {
    await this.need(service);
    const now = this.at(service);
    const old = [...SERVICES, oldFolder(backup)];
    const restored = [...SERVICES, restoreFolder(backup)];
    if ((await lookInside(this.root, restored))?.kind !== "folder") throw new HostError("NOT_FOUND", "Nothing was unpacked to restore");
    if (await lookInside(this.root, old)) throw new HostError("FILE_EXISTS", "A restore of this backup was not cleaned up yet");
    if (await this.working(service)) throw new HostError("BACKUP_BUSY", "The service still runs in its folder");
    await moveInside(this.root, now, old);
    try {
      await moveInside(this.root, restored, now);
    } catch (err) {
      await moveInside(this.root, old, now);
      throw err;
    }
    await this.takeOver(old, now);
  }

  /** What no backup holds goes along from the folder before, where there is nothing of its name. */
  private async takeOver(from: string[], to: string[]): Promise<void> {
    for (const name of KEPT_AT_RESTORE) {
      // rename() replaces a file or an empty folder without a word.
      if (await lookInside(this.root, [...to, name])) continue;
      await moveInside(this.root, [...from, name], [...to, name]).catch(() => {});
    }
  }

  /** The folder from before the swap takes its place again. Nothing to do where there is none. */
  async swapBack(service: string, backup: string): Promise<void> {
    const now = this.at(service);
    const old = [...SERVICES, oldFolder(backup)];
    if ((await lookInside(this.root, old))?.kind !== "folder") return;
    if (await lookInside(this.root, now)) {
      await this.takeOver(now, old);
      await this.setAside(now, backup);
    }
    await moveInside(this.root, old, now);
  }

  private async setAside(folder: string[], backup: string): Promise<void> {
    await moveInside(this.root, folder, [...SERVICES, `${SET_ASIDE}${backup}-${randomBytes(6).toString("hex")}`]);
  }

  /**
   * Ends a restore, or what is left of one: the service has the one folder
   * that is its, and the others are set aside. Nothing is removed here, so
   * nothing in them can keep this from its end.
   *
   * Both folders of the restore still there, or the service's own missing:
   * the swap never came to its end, and the old one is the service's. A
   * folder in its place then is one CloudNet made for a start in between.
   */
  async settle(service: string, backup: string): Promise<void> {
    const now = this.at(service);
    const old = [...SERVICES, oldFolder(backup)];
    const restored = [...SERVICES, restoreFolder(backup)];
    const unpacked = await lookInside(this.root, restored);
    if ((await lookInside(this.root, old))?.kind === "folder") {
      const place = await lookInside(this.root, now);
      if (place?.kind === "folder" && !unpacked) {
        await this.setAside(old, backup);
      } else {
        if (place) {
          if (await this.working(service)) throw new HostError("BACKUP_BUSY", "The service runs in a folder that is not its own");
          await this.setAside(now, backup);
        }
        await moveInside(this.root, old, now);
      }
    }
    if (unpacked) await this.setAside(restored, backup);
  }

  /**
   * The links in a template, at or below a path or on the way to it. CloudNet
   * deletes through a link to a folder, so the panel asks before it has it
   * delete anything (lib/networks/template-links.ts). Every link counts, also
   * one to a file or to nowhere, and none is gone through. Nothing there is
   * no link there.
   */
  async links({ prefix, name, path: parts, below }: TemplateAt): Promise<LinksFound> {
    const way = [...TEMPLATES, prefix, name, ...parts];
    // Without what is below it, the last one is not looked at: it may be a link.
    const steps = below ? way.length : way.length - 1;
    const found: LinksFound = { links: [], whole: true };

    const meet = (at: string[]) => {
      if (found.links.length < LINKS_NAMED_MAX) found.links.push(shownPath(at));
      else found.whole = false;
    };
    const goInto = async (folder: HeldFolder, at: string[]): Promise<void> => {
      if (at.length < steps) {
        const next = way[at.length];
        const stats = await folder.look(next);
        if (stats?.isSymbolicLink()) meet([...at, next]);
        else if (stats?.isDirectory()) await enter(folder, [...at, next]);
        return;
      }
      if (!below) return;
      for (const { name: next, kind } of await folder.names()) {
        if (kind === "link") meet([...at, next]);
        else if (kind === "folder") await enter(folder, [...at, next]);
        if (!found.whole && found.links.length === LINKS_NAMED_MAX) return;
      }
    };
    const enter = async (folder: HeldFolder, at: string[]): Promise<void> => {
      const next = at[at.length - 1];
      if (at.length > FILE_DEPTH_MAX) {
        found.whole = false;
        return;
      }
      let child: HeldFolder | null = null;
      try {
        child = await folder.enter(next);
        if (child) await goInto(child, at);
        // Gone meanwhile; or its name is no text, and it cannot be asked for.
        else if (!isFileName(next)) found.whole = false;
      } catch (err) {
        const { code } = err as NodeJS.ErrnoException;
        if (err instanceof NotAPlainFileError) meet(at); // it became a link meanwhile
        else if (code === "EACCES" || code === "EPERM") found.whole = false;
        else throw err;
      } finally {
        await child?.close();
      }
    };

    const root = await this.hold([]);
    try {
      await goInto(root, []);
    } finally {
      await root.close();
    }
    return found;
  }

  /** Removes the folders restores set aside. */
  async clear(): Promise<void> {
    const services = await holdFolderInside(this.root, SERVICES);
    if (!services) return;
    let names;
    try {
      names = await services.names();
    } finally {
      await services.close();
    }
    let failed: unknown = null;
    for (const { name } of names) {
      if (name.startsWith(SET_ASIDE)) await clearInside(this.root, [...SERVICES, name]).catch((err: unknown) => (failed ??= err));
    }
    if (failed !== null) throw failed;
  }
}
