import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { b64url } from "../protocol/codec";
import { ProtocolError, list, object, whole } from "../protocol/check";
import { parseAloneItem, type AloneItem, type AloneServer } from "../protocol/reports";
import { nextCrash, type CrashStreak } from "../rules/crash";
import { nothingToStop } from "../errors";
import { isPlainName } from "../paths";
import type { Host, HostContainerEvent } from "../types";
import { writeWhole } from "./state";

/**
 * What a runner does on its own while it cannot reach the panel (design 6.6,
 * "acting alone"), from a small list the panel sends (order node.autonomy):
 *
 *   - after the node booted, it starts the kept containers of the servers
 *     set to start with the host;
 *   - a server that crashes `limit` times in a row (the panel's own rule) is
 *     stopped, so Docker does not restart it forever;
 *   - a server stopped from inside it (a /stop typed in the game: a clean
 *     exit nobody asked for) is kept stopped, as the panel keeps it, where
 *     Docker's restart policy would start it again.
 *
 * Nothing else: everything else waits for the panel. The list, the boot it
 * last handled and what it did are kept on the node's disk, so they survive
 * a reboot; what it did is reported at the next connection and forgotten
 * once the panel took it.
 *
 * While the panel can be reached the panel decides: a crash the runner could
 * hand over is the panel's to act on. Only a crash it could not hand over is
 * acted on here.
 */

const FILE = "autonomy.json";
/** Items kept for the panel at most; the oldest go first. */
const ITEMS_MAX = 200;
const SERVERS_MAX = 1000;
/** How long a stop request or an out-of-memory kill is remembered for the exit that follows (as the panel does). */
const SIGNAL_MEMORY_MS = 2 * 60_000;
/** The stop timeout of a server stopped for crashing; Docker kills it after. */
const STOP_SECONDS = 60;

export interface AutonomyList {
  crash: { limit: number; gapMs: number };
  /** Servers that start with the host. */
  servers: AloneServer[];
}

interface Kept {
  list: AutonomyList | null;
  /** The kernel boot this runner last went through its list for. */
  bootId: string | null;
  items: AloneItem[];
}

function server(value: unknown): AloneServer {
  const o = object(value, ["projectKey", "identifier"]);
  for (const part of [o.projectKey, o.identifier]) {
    if (!isPlainName(part) || part.startsWith(".") || part.length > 64) throw new ProtocolError("Not a server");
  }
  return { projectKey: o.projectKey as string, identifier: o.identifier as string };
}

/** The panel's list, checked: a crash rule in range and at most 1000 servers. */
export function parseAutonomyList(value: unknown): AutonomyList {
  const o = object(value, ["crash", "servers"]);
  const crash = object(o.crash, ["limit", "gapMs"]);
  return {
    crash: {
      limit: whole(crash.limit, 1, 100, "a crash limit"),
      gapMs: whole(crash.gapMs, 1000, 7 * 24 * 3600_000, "a time"),
    },
    servers: list(o.servers, SERVERS_MAX, "servers").map(server),
  };
}

function parseKept(value: unknown): Kept {
  const o = object(value, ["list", "bootId", "items"]);
  if (o.bootId !== null && (typeof o.bootId !== "string" || o.bootId.length > 128)) {
    throw new ProtocolError("Not a boot id");
  }
  return {
    list: o.list === null ? null : parseAutonomyList(o.list),
    bootId: o.bootId as string | null,
    items: list(o.items, ITEMS_MAX, "items").map(parseAloneItem),
  };
}

/** The kernel's id of this boot: the same for every container on the machine, new with every boot. */
export async function readBootId(): Promise<string | null> {
  try {
    const id = (await readFile("/proc/sys/kernel/random/boot_id", "utf-8")).trim();
    return /^[a-f0-9-]{8,64}$/i.test(id) ? id : null;
  } catch {
    return null;
  }
}

const itemId = () => b64url(randomBytes(16));

const sameServer = (a: AloneServer, labels: Record<string, string>) =>
  labels["aethera.project"] === a.projectKey && labels["aethera.identifier"] === a.identifier;

export class Autonomy {
  private kept: Kept = { list: null, bootId: null, items: [] };
  private saving: Promise<void> = Promise.resolve();
  private readonly streaks = new Map<string, { streak: CrashStreak; server: AloneServer; oom: boolean }>();
  /** Per container, the time of its last exit from inside (clean, not asked for), until alone() looks at it. */
  private readonly cleanExits = new Map<string, { at: number; server: AloneServer }>();
  private readonly signalled = new Map<string, number>();
  private readonly outOfMemory = new Map<string, number>();

  constructor(
    private readonly options: {
      dir: string;
      /** The node's host, behind the guard. */
      host: Host;
      bootId?: () => Promise<string | null>;
      now?: () => number;
      log?: (line: string) => void;
    },
  ) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private log(line: string): void {
    this.options.log?.(line);
  }

  /** What is on disk. A damaged file is set aside and started over: the panel sends its list again. */
  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(path.join(this.options.dir, FILE), "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    try {
      this.kept = parseKept(JSON.parse(text));
    } catch (err) {
      this.log(`${FILE} is damaged (${err instanceof Error ? err.message : String(err)}); starting without a list.`);
    }
  }

  /** Resolves once every change asked for so far is on disk (or failed). */
  async settled(): Promise<void> {
    for (let at = this.saving; ; at = this.saving) {
      await at.catch(() => {});
      if (at === this.saving) return;
    }
  }

  private save(): Promise<void> {
    const text = `${JSON.stringify(this.kept, null, 2)}\n`;
    const saved = this.saving.then(() => writeWhole(this.options.dir, FILE, text));
    this.saving = saved.catch((err) => this.log(`Could not keep ${FILE}: ${err instanceof Error ? err.message : err}`));
    return saved;
  }

  get list(): AutonomyList | null {
    return this.kept.list;
  }

  async setList(value: unknown): Promise<void> {
    this.kept = { ...this.kept, list: parseAutonomyList(value) };
    await this.save();
  }

  /** What it did and has not yet reported, oldest first. */
  pending(): AloneItem[] {
    return [...this.kept.items];
  }

  /** The panel took these: forgotten. */
  async taken(ids: string[]): Promise<void> {
    const gone = new Set(ids);
    const items = this.kept.items.filter((item) => !gone.has(item.id));
    if (items.length === this.kept.items.length) return;
    this.kept = { ...this.kept, items };
    await this.save();
  }

  private record(item: AloneItem): void {
    this.kept = { ...this.kept, items: [...this.kept.items, item].slice(-ITEMS_MAX) };
  }

  /**
   * Every event of a server's container, handed over or not: the row of
   * crashes is counted by the panel's rule (a stop that was asked for, or a
   * clean exit, is no crash).
   */
  observe(event: HostContainerEvent): void {
    const id = event.containerId;
    if (event.action === "kill") {
      this.signalled.set(id, this.now());
      return;
    }
    if (event.action === "oom") {
      this.outOfMemory.set(id, this.now());
      return;
    }
    if (event.action === "destroy") {
      this.streaks.delete(id);
      this.cleanExits.delete(id);
      return;
    }
    if (event.action !== "die") return;
    // Only a container's last exit can be one from inside it.
    this.cleanExits.delete(id);

    const recent = (map: Map<string, number>) => {
      const at = map.get(id);
      map.delete(id);
      return at !== undefined && this.now() - at <= SIGNAL_MEMORY_MS;
    };
    const asked = recent(this.signalled);
    const oom = recent(this.outOfMemory);
    // A stop that was asked for (by the panel halting it, a user, or this
    // runner) ends the row: the container's next run starts a new one.
    if (asked) {
      this.streaks.delete(id);
      return;
    }
    const exitCode = Number.parseInt(event.attributes.exitCode ?? "", 10);
    if (!Number.isFinite(exitCode)) return;
    const projectKey = event.attributes["aethera.project"];
    const identifier = event.attributes["aethera.identifier"];
    if (exitCode === 0 && !oom) {
      // No crash: a stop from inside the server, for alone() to keep.
      if (projectKey && identifier) this.cleanExits.set(id, { at: event.time, server: { projectKey, identifier } });
      return;
    }
    if (!projectKey || !identifier) return;

    const before = this.streaks.get(id)?.streak;
    const gap = this.kept.list?.crash.gapMs;
    // The panel's rule, with the gap the panel sent.
    const inRow = before && !before.halted && gap !== undefined && event.time - before.lastAt > gap ? undefined : before;
    const { streak } = nextCrash(inRow, { exitCode, at: event.time });
    this.streaks.set(id, { streak, server: { projectKey, identifier }, oom });
  }

  /**
   * An event the panel did not get (it could not be reached). If it ends a
   * row of crashes as long as the limit, the container is stopped here; a
   * stop from inside the server is kept (keepStopped).
   */
  async alone(event: HostContainerEvent): Promise<void> {
    if (event.action !== "die") return;
    const clean = this.cleanExits.get(event.containerId);
    if (clean && clean.at === event.time) {
      this.cleanExits.delete(event.containerId);
      await this.keepStopped(event.containerId, clean);
      return;
    }
    const limit = this.kept.list?.crash.limit;
    const row = this.streaks.get(event.containerId);
    if (!limit || !row || row.streak.halted || row.streak.count < limit || row.streak.lastAt !== event.time) return;

    row.streak = { ...row.streak, halted: true };
    try {
      await this.options.host.containers.stop(event.containerId, STOP_SECONDS);
    } catch (err) {
      this.log(`Could not stop a server that keeps crashing: ${err instanceof Error ? err.message : String(err)}`);
      row.streak = { ...row.streak, halted: false };
      return;
    }
    this.log(
      `Server ${row.server.projectKey}/${row.server.identifier} crashed ${row.streak.count} times in a row ` +
        "while the panel could not be reached: stopped.",
    );
    this.record({
      id: itemId(),
      type: "crash-stopped",
      at: this.now(),
      server: row.server,
      containerId: event.containerId,
      count: row.streak.count,
      exitCode: row.streak.lastExitCode,
      oom: row.oom,
      firstAt: row.streak.firstAt,
    });
    await this.save();
  }

  /**
   * A server stopped from inside it while the panel could not be reached:
   * stopped again as the panel would (Docker has started it again, or is
   * about to; the host's stop waits for that), and kept for the panel. One
   * Docker did not start again (or that is gone) is stopped already, and
   * kept for the panel as well. Only by a runner that has the panel's list:
   * it acts on the panel's rules.
   */
  private async keepStopped(containerId: string, exit: { server: AloneServer }): Promise<void> {
    if (!this.kept.list) return;
    const name = `${exit.server.projectKey}/${exit.server.identifier}`;
    try {
      await this.options.host.containers.stop(containerId, STOP_SECONDS);
    } catch (err) {
      if (!nothingToStop(err)) {
        // The panel's compare finds the server as it is once it is back.
        this.log(`Could not keep ${name} stopped after a stop from inside it: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
    this.log(`Server ${name} was stopped from inside it while the panel could not be reached: kept stopped.`);
    this.record({ id: itemId(), type: "clean-stopped", at: this.now(), server: exit.server, containerId });
    await this.save();
  }

  /**
   * After the node booted (a kernel boot id it has not gone through yet):
   * starts the kept container of every server on the list that is not
   * running. The first boot it sees (right after enrollment) is only noted.
   */
  async bootStart(): Promise<void> {
    const bootId = await (this.options.bootId ?? readBootId)();
    if (!bootId || bootId === this.kept.bootId) return;
    const first = this.kept.bootId === null;
    this.kept = { ...this.kept, bootId };
    const servers = this.kept.list?.servers ?? [];
    if (first || servers.length === 0) {
      await this.save();
      return;
    }

    let containers: Awaited<ReturnType<Host["containers"]["list"]>> = [];
    let labels: (Record<string, string> | null)[] = [];
    try {
      containers = await this.options.host.containers.list({ all: true });
      labels = await Promise.all(
        containers.map((c) =>
          this.options.host.containers
            .inspect(c.id)
            .then((seen) => seen?.labels ?? null)
            .catch(() => null),
        ),
      );
    } catch (err) {
      this.log(`After the boot, Docker could not be asked: ${err instanceof Error ? err.message : String(err)}`);
    }

    // One at a time: a modded server takes a lot of CPU and disk while it loads.
    for (const wanted of servers) {
      const i = labels.findIndex((l) => !!l && sameServer(wanted, l));
      if (i < 0) {
        this.record({ id: itemId(), type: "boot-missing", at: this.now(), server: wanted });
        continue;
      }
      const container = containers[i];
      if (container.state === "running" || container.state === "restarting") continue;
      try {
        await this.options.host.containers.start(container.id);
        this.log(`Started ${wanted.projectKey}/${wanted.identifier} after the boot.`);
        this.record({ id: itemId(), type: "boot-started", at: this.now(), server: wanted, containerId: container.id });
      } catch (err) {
        this.log(
          `Could not start ${wanted.projectKey}/${wanted.identifier} after the boot: ${err instanceof Error ? err.message : err}`,
        );
        this.record({ id: itemId(), type: "boot-failed", at: this.now(), server: wanted, containerId: container.id });
      }
    }
    this.record({ id: itemId(), type: "booted", at: this.now() });
    await this.save();
  }
}
