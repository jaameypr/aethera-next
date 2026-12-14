import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../../errors";
import { writeWhole } from "../../local/write-whole";
import { fail, list, object, ProtocolError } from "../../protocol/check";
import { OPEN_PORTS_MAX, PORT_MIN, parsePortSpec, type PortList, type PortSpec } from "../../protocol/cloudnet";
import { readSmall, type CloudnetConfig } from "../config";
import { alreadyOpen, closeProblem, openProblem, portList, problemMessage } from "../port-rules";
import { takeLock } from "./lock";
import { HELPER_RUNTIME_MAX_MS } from "./request";
import type { HelperSystem } from "./system";

/**
 * The root helper's book of the ports it opened: the only ports it ever
 * closes, so nothing the install opened, nor a rule an admin added by hand,
 * is closed from the panel. ufw's exit code cannot tell whether a rule was
 * there (deleting a missing rule exits 0), so the book alone decides.
 *
 *   /var/lib/aethera/cloudnet-helper/ports.json        root:root 0600
 *   {"opened":[{"port":25570,"proto":"tcp"},…]}        sorted: tcp before udp, then by port
 *   /var/lib/aethera/cloudnet-helper/ports.json.lock   root:root 0600, while a helper changes it
 *
 * Every rule the helper adds is in the book before ufw is run, and leaves it
 * only once ufw took it away: a port that is open is always one the panel
 * can close.
 *
 *   open   refuse when ufw has a rule for the port that is not the panel's
 *          (an owner's, by hand: closing ours would delete it); save the
 *          book with the port; run `ufw allow` unless the panel's rule is
 *          there already; if ufw fails, run `ufw delete` and drop the port
 *          from the book only if that worked
 *   close  run `ufw delete`, then save the book without the port
 *
 * A change happens under the book's lock (change()), from loading to the
 * last save, and every save reads the book again and adds or drops its one
 * port: no helper ever writes back a list it read before another's change.
 */

export const HELPER_STATE_DIR = "/var/lib/aethera/cloudnet-helper";
export const PORTS_FILE = "ports.json";
/** Next to the book: there while a helper changes it. */
export const LOCK_SUFFIX = ".lock";
/** How long a helper waits for another one to finish with the book. */
export const BOOK_LOCK_WAIT_MS = 10_000;
/** 64 ports are about 2.5 KiB. */
const BOOK_MAX_BYTES = 64 * 1024;

const CHECKS_OWNERS = process.platform !== "win32";

function sorted(specs: readonly PortSpec[]): PortSpec[] {
  return specs
    .map((one) => ({ port: one.port, proto: one.proto }))
    .sort((a, b) => (a.proto === b.proto ? a.port - b.port : a.proto === "tcp" ? -1 : 1));
}

function same(a: PortSpec, b: PortSpec): boolean {
  return a.port === b.port && a.proto === b.proto;
}

function without(specs: readonly PortSpec[], spec: PortSpec): PortSpec[] {
  return specs.filter((one) => !same(one, spec));
}

function parseBook(value: unknown): PortSpec[] {
  const o = object(value, ["opened"]);
  const opened = list(o.opened, OPEN_PORTS_MAX, "opened ports").map(parsePortSpec);
  if (opened.some((one) => one.port < PORT_MIN)) fail("A port below the lowest the helper opens");
  if (new Set(opened.map((one) => `${one.port}/${one.proto}`)).size !== opened.length) fail("A port named twice");
  return opened;
}

/**
 * The book in `file`: empty when there is none yet. Refused when it is not
 * a plain file, when others than its owner may write it, when it belongs to
 * another user than the helper's, or when it is not one the helper wrote
 * (exact fields, no port twice, none below 1024, 64 at most).
 */
async function readBook(file: string): Promise<PortSpec[]> {
  try {
    await lstat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`The helper's port book cannot be read (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  const read = await readSmall(file, BOOK_MAX_BYTES);
  if (CHECKS_OWNERS) {
    if (read.mode & 0o022) throw new Error(`The helper's port book may be written by others (mode ${read.mode.toString(8)})`);
    if (read.uid !== process.getuid?.()) throw new Error("The helper's port book belongs to another user");
  }
  try {
    return parseBook(JSON.parse(read.text));
  } catch (err) {
    const why = err instanceof ProtocolError ? err.message : "Not JSON";
    throw new Error(`The helper's port book is not one it wrote: ${why}`);
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function name(spec: PortSpec): string {
  return `${spec.port}/${spec.proto}`;
}

export class PortBook {
  private list: PortSpec[];
  private changing = false;

  private constructor(
    private readonly file: string,
    opened: PortSpec[],
  ) {
    this.list = sorted(opened);
  }

  /** The book in `file` as it is now, to read (see readBook): it changes nothing. */
  static async load(file: string): Promise<PortBook> {
    return new PortBook(file, await readBook(file));
  }

  /**
   * The book in `file`, loaded under its lock, for `work` to open or close a
   * port; the lock is let go after, whatever happened. Waits up to
   * `waitMs` for another helper; a lock its holder left behind is taken
   * over (lock.ts).
   */
  static async change<T>(file: string, work: (book: PortBook) => Promise<T>, o: { waitMs?: number } = {}): Promise<T> {
    try {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
    } catch (err) {
      throw new Error(`The helper's folder cannot be made (${(err as NodeJS.ErrnoException).code ?? message(err)})`);
    }
    const release = await takeLock(`${file}${LOCK_SUFFIX}`, {
      waitMs: o.waitMs ?? BOOK_LOCK_WAIT_MS,
      staleMs: HELPER_RUNTIME_MAX_MS,
    });
    try {
      const book = await PortBook.load(file);
      book.changing = true;
      return await work(book);
    } finally {
      await release();
    }
  }

  /** The ports the helper opened, sorted as saved. */
  get opened(): PortSpec[] {
    return this.list.map((one) => ({ port: one.port, proto: one.proto }));
  }

  /** Opens `spec` if the port rules allow it; the ports open after. */
  async open(spec: PortSpec, c: CloudnetConfig, sys: HelperSystem): Promise<PortList> {
    this.mustChange();
    const problem = openProblem(spec, c, this.list);
    if (problem) throw new HostError(problem, problemMessage(problem, spec));
    if (alreadyOpen(spec, c, this.list)) return portList(c, this.opened);

    // ufw matches a rule without its comment: `ufw allow ... comment` would
    // take the owner's over ("Rule updated": our comment, and an allow where
    // a deny or limit was), and `ufw delete` (a close, or the undo below)
    // would remove it (ufw 0.36.1 and 0.36.2, PR A's fix wave).
    const found = await sys.existingRule(spec);
    if (found === "other") {
      throw new HostError(
        "OPEN_OUTSIDE_PANEL",
        `${name(spec)} is already open outside the panel: ufw has a rule for it that the panel did not add, so the panel neither opens nor closes it`,
      );
    }
    // In the book first: if the helper stops half-way, the port is one the panel can close.
    await this.save((opened) => [...without(opened, spec), spec]);
    // The panel's rule, there already (a book that had lost it): kept, and in the book again.
    if (found === "panel") return portList(c, this.opened);
    try {
      await sys.ufwAllow(spec);
    } catch (err) {
      // The pre-check found no rule: the one to take away can only be ours.
      try {
        await sys.ufwDelete(spec);
      } catch (undo) {
        throw new Error(
          `ufw could not open ${name(spec)}: ${message(err)}. Taking its rule away failed too (${message(undo)}): ` +
            "it stays in the list, so it can be closed",
        );
      }
      try {
        await this.save((opened) => without(opened, spec));
      } catch {
        // Kept in the book: closing it again is harmless (ufw deletes a missing rule without a word).
      }
      throw new Error(`ufw could not open ${name(spec)}: ${message(err)}`);
    }
    return portList(c, this.opened);
  }

  /** Closes `spec` if the helper opened it and the port rules allow it; the ports open after. */
  async close(spec: PortSpec, c: CloudnetConfig, sys: HelperSystem): Promise<PortList> {
    this.mustChange();
    const problem = closeProblem(spec, c, this.list);
    if (problem) throw new HostError(problem, problemMessage(problem, spec));
    try {
      await sys.ufwDelete(spec);
    } catch (err) {
      throw new Error(`ufw could not close ${name(spec)}: ${message(err)}`);
    }
    // Out of the book only once ufw took the rule away.
    await this.save((opened) => without(opened, spec));
    return portList(c, this.opened);
  }

  private mustChange(): void {
    if (!this.changing) throw new Error("The port book is changed under its lock only");
  }

  /** Reads the book again, changes it with `change` (its one port), and saves it. */
  private async save(change: (opened: PortSpec[]) => PortSpec[]): Promise<void> {
    const next = sorted(change(await readBook(this.file)));
    try {
      await writeWhole(path.dirname(this.file), path.basename(this.file), `${JSON.stringify({ opened: next })}\n`, {
        dir: 0o755,
        file: 0o600,
      });
    } catch (err) {
      throw new Error(`The helper's port book cannot be written (${(err as NodeJS.ErrnoException).code ?? message(err)})`);
    }
    this.list = next;
  }
}
