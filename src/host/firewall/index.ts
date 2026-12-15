import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../errors";
import type { LocalHostDeps } from "../local/deps";
import { writeWhole } from "../local/write-whole";
import { FIREWALL_DIR, FIREWALL_FILE_MAX_BYTES, PORTS_FILE, STATUS_FILE } from "../rules/firewall";
import type { FirewallState, HostFirewall } from "../types";
import { createFirewallDocker, type FirewallDocker } from "./docker";
import { firewallList, portsFileText } from "./ports";
import { checkFirewallState, FIREWALL_OFF } from "./status";

/**
 * The runner's side of the node's firewall: it keeps
 * `<data>/.aethera-firewall/ports.json` in step with the ports Aethera's
 * containers publish, and which of them run now. The firewall's sync on the
 * node (put there by the installer's --firewall) reads it and lets those
 * ports in. The runner runs no ufw or iptables itself.
 */
export interface LocalFirewall extends HostFirewall {
  /** Follows Docker's events, then writes the list, and again every 5 minutes. The panel never calls it. */
  start(): Promise<void>;
  stop(): void;
  /** Writes the list of the containers there now, when it changed. */
  refresh(): Promise<void>;
}

/** The least time between two refreshes an event starts: a crash loop's starts and stops make one a second at most. */
const REFRESH_GAP_MS = 1000;
/**
 * A refresh this often whatever the events say: a container created or
 * removed while Docker's event stream was down (Docker restarted), or a
 * refresh that failed, is caught up with. An unchanged list writes nothing.
 */
export const FIREWALL_RESYNC_MS = 5 * 60_000;
const STATUS_UNREADABLE = "The firewall's status file cannot be read";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function entryKind(target: string): Promise<{ kind: "missing" | "folder" | "file" | "other"; size: number }> {
  try {
    const info = await lstat(target);
    const kind = info.isSymbolicLink() ? "other" : info.isDirectory() ? "folder" : info.isFile() ? "file" : "other";
    return { kind, size: info.size };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing", size: 0 };
    throw err;
  }
}

/**
 * Writes ports.json where the sync reads it, 0644 in a 0755 folder. Never
 * through a link: the folder and the file are looked at first, and only a
 * plain one, or nothing, is accepted. True when the bytes changed.
 */
export async function writePortsFile(dataDir: string, text: string): Promise<boolean> {
  const dir = path.join(dataDir, FIREWALL_DIR);
  const file = path.join(dir, PORTS_FILE);
  const folder = await entryKind(dir);
  if (folder.kind !== "missing" && folder.kind !== "folder") throw new HostError("REFUSED", `${dir} is not a plain folder`);
  const before = await entryKind(file);
  if (before.kind !== "missing" && before.kind !== "file") throw new HostError("REFUSED", `${file} is not a plain file`);
  const bytes = Buffer.from(text, "utf-8");
  if (before.kind === "file" && before.size === bytes.length && (await readFile(file)).equals(bytes)) return false;
  await writeWhole(dir, PORTS_FILE, text, { dir: 0o755, file: 0o644 });
  return true;
}

/** Reads at most `max` bytes of the opened file, and one more if there are more. */
async function readCapped(handle: Awaited<ReturnType<typeof open>>, max: number): Promise<Buffer> {
  const buffer = Buffer.alloc(max + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

/**
 * What the firewall's sync applied last, from its status.json, checked. No
 * folder or no file: the firewall is off. A link, something that is not a
 * plain file, more than 64 KiB, bad JSON or a status that fails its check:
 * an error state that says the file cannot be read.
 */
export async function readFirewallStatus(dataDir: string): Promise<FirewallState> {
  const off = (): FirewallState => ({ ...FIREWALL_OFF, ports: [], sshPorts: [] });
  const unreadable = (): FirewallState => ({ ...off(), error: STATUS_UNREADABLE });
  const dir = path.join(dataDir, FIREWALL_DIR);
  const file = path.join(dir, STATUS_FILE);
  let bytes: Buffer;
  try {
    const folder = await entryKind(dir);
    if (folder.kind === "missing") return off();
    if (folder.kind !== "folder") return unreadable();
    const before = await entryKind(file);
    if (before.kind === "missing") return off();
    if (before.kind !== "file" || before.size > FIREWALL_FILE_MAX_BYTES) return unreadable();
    // Not through a link put in its place since, and never held up by a pipe.
    const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    try {
      if (!(await handle.stat()).isFile()) return unreadable();
      bytes = await readCapped(handle, FIREWALL_FILE_MAX_BYTES);
    } finally {
      await handle.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // The sync's off removes the file.
    return code === "ENOENT" || code === "ENOTDIR" ? off() : unreadable();
  }
  if (bytes.length > FIREWALL_FILE_MAX_BYTES) return unreadable();
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf-8"));
  } catch {
    return unreadable();
  }
  return checkFirewallState(value) ?? unreadable();
}

export function createLocalFirewall(deps: LocalHostDeps, options: { docker?: FirewallDocker } = {}): LocalFirewall {
  const firewallDocker = async (): Promise<FirewallDocker> =>
    options.docker ?? createFirewallDocker(await deps.docker.getDockerClient());

  /** One refresh at a time: each waits for the one before. */
  let queue: Promise<void> = Promise.resolve();

  function refresh(): Promise<void> {
    const result = queue.then(async () => {
      // Written whole, even past the sync's limits: the sync then refuses it,
      // keeps its last rules and says why in status.json, which the node page shows.
      const list = firewallList(await (await firewallDocker()).listAethera());
      await writePortsFile(deps.storage.getDataDir(), portsFileText(list));
    });
    queue = result.catch(() => undefined);
    return result;
  }

  let unsubscribe: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastRefresh = 0;
  let resync: ReturnType<typeof setInterval> | null = null;

  /** A server's container or the router came or went, started or stopped: one refresh, at most once a second. */
  function onEvent(e: { labels: Record<string, string> }): void {
    const type = e.labels["aethera.type"];
    if (type === "minecraft" || type === "router") soon();
  }

  /** One refresh, at most once a second: for an event, or for the events missed while the stream was away. */
  function soon(): void {
    if (timer) return;
    timer = setTimeout(
      () => {
        timer = null;
        lastRefresh = Date.now();
        refresh().catch((err) =>
          console.error(`[firewall] The list of ports could not be written after Docker's events: ${message(err)}`),
        );
      },
      Math.max(0, lastRefresh + REFRESH_GAP_MS - Date.now()),
    );
  }

  /** Follows Docker's events, unless it does already or was stopped meanwhile; then writes the list. */
  async function follow(): Promise<void> {
    const docker = await firewallDocker();
    if (!resync) return;
    // A die missed while the stream was away would keep that port open over
    // IPv6 until the next 5-minute refresh: one refresh once it is open again.
    unsubscribe ??= docker.events(onEvent, soon);
    await refresh();
  }

  return {
    async start() {
      // Before the first try: a start without Docker, or whose refresh
      // failed, is caught up with too.
      resync ??= setInterval(() => {
        follow().catch((err) =>
          console.error(`[firewall] The list of ports could not be written (every 5 minutes): ${message(err)}`),
        );
      }, FIREWALL_RESYNC_MS);
      resync.unref?.();
      await follow();
    },

    stop() {
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearTimeout(timer);
      timer = null;
      if (resync) clearInterval(resync);
      resync = null;
    },

    refresh,

    status: () => readFirewallStatus(deps.storage.getDataDir()),
  };
}
