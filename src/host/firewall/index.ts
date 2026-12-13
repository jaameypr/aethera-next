import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { HostError } from "../errors";
import type { LocalHostDeps } from "../local/deps";
import { writeWhole } from "../local/write-whole";
import { FIREWALL_DIR, FIREWALL_PORTS_MAX, PORTS_FILE } from "../rules/firewall";
import { createFirewallDocker, type FirewallDocker } from "./docker";
import { firewallPorts, portsFileText } from "./ports";

/**
 * The runner's side of the node's firewall: it keeps
 * `<data>/.aethera-firewall/ports.json` in step with the ports Aethera's
 * containers publish. The firewall's sync on the node (put there by the
 * installer's --firewall) reads it and lets those ports in. The runner runs
 * no ufw or iptables itself.
 */
export interface LocalFirewall {
  /** Follows Docker's events, then writes the list. The panel never calls it. */
  start(): Promise<void>;
  stop(): void;
  /** Writes the list of the containers there now, when it changed. */
  refresh(): Promise<void>;
}

const REFRESH_GAP_MS = 1000;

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

export function createLocalFirewall(deps: LocalHostDeps, options: { docker?: FirewallDocker } = {}): LocalFirewall {
  const firewallDocker = async (): Promise<FirewallDocker> =>
    options.docker ?? createFirewallDocker(await deps.docker.getDockerClient());

  /** One refresh at a time: each waits for the one before. */
  let queue: Promise<void> = Promise.resolve();

  function refresh(): Promise<void> {
    const result = queue.then(async () => {
      const ports = firewallPorts(await (await firewallDocker()).listAethera());
      // The sync would refuse the whole list: the one there stays, as it would.
      if (ports.length > FIREWALL_PORTS_MAX) {
        throw new HostError(
          "REFUSED",
          `The containers publish ${ports.length} ports, more than the ${FIREWALL_PORTS_MAX} the firewall's list takes: the list stays as it was`,
        );
      }
      await writePortsFile(deps.storage.getDataDir(), portsFileText(ports));
    });
    queue = result.catch(() => undefined);
    return result;
  }

  let unsubscribe: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastRefresh = 0;

  /** A server's container or the router came or went: one refresh, at most once a second. */
  function onEvent(e: { labels: Record<string, string> }): void {
    const type = e.labels["aethera.type"];
    if ((type !== "minecraft" && type !== "router") || timer) return;
    timer = setTimeout(
      () => {
        timer = null;
        lastRefresh = Date.now();
        refresh().catch((err) =>
          console.error(`[firewall] The list of ports could not be written after a container event: ${message(err)}`),
        );
      },
      Math.max(0, lastRefresh + REFRESH_GAP_MS - Date.now()),
    );
  }

  return {
    async start() {
      const docker = await firewallDocker();
      unsubscribe ??= docker.events(onEvent);
      await refresh();
    },

    stop() {
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearTimeout(timer);
      timer = null;
    },

    refresh,
  };
}
