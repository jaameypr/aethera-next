import { mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { FilesClient } from "@/host/cloudnet/files/client";
import { runFilesHelper } from "@/host/cloudnet/files/main";
import { createBackupHandlers } from "@/host/cloudnet/backups/handlers";
import { createFilesHandlers } from "@/host/cloudnet/files/handlers";

/**
 * A CloudNet folder with the static service Survival-1, and the files helper
 * behind a socket of its own, as systemd would start one per connection.
 */
export interface FilesStand {
  /** CloudNet's folder. */
  root: string;
  /** Where the static services are. */
  services: string;
  /** The folder of Survival-1. */
  folder: string;
  /** Besides CloudNet's folder: nothing in it may ever be reached. */
  outside: string;
  client: FilesClient;
  socketPath: string;
  log: string[];
  /** Connections to the helper so far, and those open now. */
  connections: { made: number; open: number };
  close(): Promise<void>;
}

export async function filesStand(o: { admit?: () => Promise<string | null>; aliveMs?: number } = {}): Promise<FilesStand> {
  const base = await mkdtemp(path.join(os.tmpdir(), "aethera-cloudnet-files-"));
  const root = path.join(base, "cloudnet");
  const services = path.join(root, "local", "services");
  const folder = path.join(services, "Survival-1");
  const outside = path.join(base, "outside");
  await mkdir(folder, { recursive: true });
  await mkdir(outside);
  const name = `aethera-files-${randomBytes(6).toString("hex")}.sock`;
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(base, "s");
  const log: string[] = [];
  const connections = { made: 0, open: 0 };
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    connections.made++;
    connections.open++;
    socket.once("close", () => connections.open--);
    void runFilesHelper({
      aliveMs: o.aliveMs,
      input: socket,
      output: socket,
      admit: o.admit ?? (async () => null),
      root: async () => root,
      log: (line) => log.push(line),
      // As the process would end.
    }).finally(() => socket.destroySoon());
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    root,
    services,
    folder,
    outside,
    client: new FilesClient({ socketPath }),
    socketPath,
    log,
    connections,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      // A runner of the test may still be writing its last note.
      await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    },
  };
}

export async function gathered(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const part of source) parts.push(part);
  return Buffer.concat(parts);
}

export async function* pieces(...parts: (string | Uint8Array)[]): AsyncGenerator<Buffer> {
  for (const part of parts) yield Buffer.from(part as string);
}

/** The handlers of a runner's files and backups, for a test that gives it none of these orders. */
export function noDisk() {
  const none = {} as never;
  return {
    ...createFilesHandlers({ files: none, transfers: none, cloudnetDir: "", change: (_service, work) => work() }),
    ...createBackupHandlers({ backups: none, store: none, transfers: none }),
  };
}
