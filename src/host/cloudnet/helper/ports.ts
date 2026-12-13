import { lstat } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../../errors";
import { writeWhole } from "../../local/write-whole";
import { fail, list, object, ProtocolError } from "../../protocol/check";
import { OPEN_PORTS_MAX, PORT_MIN, parsePortSpec, type PortList, type PortSpec } from "../../protocol/cloudnet";
import { readSmall, type CloudnetConfig } from "../config";
import { alreadyOpen, closeProblem, openProblem, portList, problemMessage } from "../port-rules";
import type { HelperSystem } from "./system";

/**
 * The root helper's book of the ports it opened: the only ports it ever
 * closes, so nothing the install opened, nor a rule an admin added by hand,
 * is closed from the panel. ufw's exit code cannot tell whether a rule was
 * there (deleting a missing rule exits 0), so the book alone decides.
 *
 *   /var/lib/aethera/cloudnet-helper/ports.json   root:root 0600
 *   {"opened":[{"port":25570,"proto":"tcp"},…]}   sorted: tcp before udp, then by port
 *
 * Every rule the helper adds is in the book before ufw is run, and leaves it
 * only once ufw took it away: a port that is open is always one the panel
 * can close.
 *
 *   open   save the book with the port, run `ufw allow`; if ufw fails, run
 *          `ufw delete` and drop the port from the book only if that worked
 *   close  run `ufw delete`, then save the book without the port
 */

export const HELPER_STATE_DIR = "/var/lib/aethera/cloudnet-helper";
export const PORTS_FILE = "ports.json";
/** 64 ports are about 2.5 KiB. */
const BOOK_MAX_BYTES = 64 * 1024;

const CHECKS_OWNERS = process.platform !== "win32";

function sorted(specs: readonly PortSpec[]): PortSpec[] {
  return specs
    .map((one) => ({ port: one.port, proto: one.proto }))
    .sort((a, b) => (a.proto === b.proto ? a.port - b.port : a.proto === "tcp" ? -1 : 1));
}

function parseBook(value: unknown): PortSpec[] {
  const o = object(value, ["opened"]);
  const opened = list(o.opened, OPEN_PORTS_MAX, "opened ports").map(parsePortSpec);
  if (opened.some((one) => one.port < PORT_MIN)) fail("A port below the lowest the helper opens");
  if (new Set(opened.map((one) => `${one.port}/${one.proto}`)).size !== opened.length) fail("A port named twice");
  return opened;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function name(spec: PortSpec): string {
  return `${spec.port}/${spec.proto}`;
}

export class PortBook {
  private list: PortSpec[];

  private constructor(
    private readonly file: string,
    opened: PortSpec[],
  ) {
    this.list = sorted(opened);
  }

  /**
   * The book in `file`: empty when there is none yet. Refused when it is not
   * a plain file, when others than its owner may write it, when it belongs
   * to another user than the helper's, or when it is not one the helper
   * wrote (exact fields, no port twice, none below 1024, 64 at most).
   */
  static async load(file: string): Promise<PortBook> {
    try {
      await lstat(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return new PortBook(file, []);
      throw new Error(`The helper's port book cannot be read (${(err as NodeJS.ErrnoException).code ?? "error"})`);
    }
    const { text, uid, mode } = await readSmall(file, BOOK_MAX_BYTES);
    if (CHECKS_OWNERS) {
      if (mode & 0o022) throw new Error(`The helper's port book may be written by others (mode ${mode.toString(8)})`);
      if (uid !== process.getuid?.()) throw new Error("The helper's port book belongs to another user");
    }
    try {
      return new PortBook(file, parseBook(JSON.parse(text)));
    } catch (err) {
      const why = err instanceof ProtocolError ? err.message : "Not JSON";
      throw new Error(`The helper's port book is not one it wrote: ${why}`);
    }
  }

  /** The ports the helper opened, sorted as saved. */
  get opened(): PortSpec[] {
    return this.list.map((one) => ({ port: one.port, proto: one.proto }));
  }

  /** Opens `spec` if the port rules allow it; the ports open after. */
  async open(spec: PortSpec, c: CloudnetConfig, sys: HelperSystem): Promise<PortList> {
    const problem = openProblem(spec, c, this.list);
    if (problem) throw new HostError(problem, problemMessage(problem, spec));
    if (alreadyOpen(spec, c, this.list)) return portList(c, this.opened);

    const before = this.list;
    const after = sorted([...before, spec]);
    // In the book first: if the helper stops half-way, the port is one the panel can close.
    await this.save(after);
    try {
      await sys.ufwAllow(spec);
    } catch (err) {
      try {
        await sys.ufwDelete(spec);
      } catch (undo) {
        throw new Error(
          `ufw could not open ${name(spec)}: ${message(err)}. Taking its rule away failed too (${message(undo)}): ` +
            "it stays in the list, so it can be closed",
        );
      }
      try {
        await this.save(before);
      } catch {
        // Kept in the book: closing it again is harmless (ufw deletes a missing rule without a word).
      }
      throw new Error(`ufw could not open ${name(spec)}: ${message(err)}`);
    }
    return portList(c, this.opened);
  }

  /** Closes `spec` if the helper opened it and the port rules allow it; the ports open after. */
  async close(spec: PortSpec, c: CloudnetConfig, sys: HelperSystem): Promise<PortList> {
    const problem = closeProblem(spec, c, this.list);
    if (problem) throw new HostError(problem, problemMessage(problem, spec));
    try {
      await sys.ufwDelete(spec);
    } catch (err) {
      throw new Error(`ufw could not close ${name(spec)}: ${message(err)}`);
    }
    // Out of the book only once ufw took the rule away.
    await this.save(this.list.filter((one) => one.port !== spec.port || one.proto !== spec.proto));
    return portList(c, this.opened);
  }

  private async save(opened: PortSpec[]): Promise<void> {
    const next = sorted(opened);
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
