import type { CloudnetFilesOrderType } from "../protocol/cloudnet-files";
import type { PanelClient } from "../runner/client";
import type { OrderFn } from "../runner/order-handler";
import { RunnerTransfers } from "../runner/transfer";
import { ServiceControl } from "./backups/control";
import { createBackupHandlers } from "./backups/handlers";
import { ServiceBackups } from "./backups/jobs";
import { BackupJournal } from "./backups/journal";
import { Maintenance } from "./backups/maintenance";
import { Saving } from "./backups/saving";
import { BackupStore } from "./backups/store";
import type { CloudnetConfig } from "./config";
import { FilesClient } from "./files/client";
import { createFilesHandlers } from "./files/handlers";
import type { RestCredentials } from "./rest";

/**
 * The files and backups of static services, put together for a runner that
 * starts: what the one before it left under way is brought to its end first
 * of all, whether or not the panel can be reached.
 */

/** Transfers at once. Each holds two pieces of 8 MiB, and the runner's unit gives it 256 MB in all. */
const TRANSFERS_MAX = 4;

export async function createDisk(d: {
  config: CloudnetConfig;
  backupsDir: string;
  credentials: () => Promise<RestCredentials>;
  client: PanelClient;
  signal: AbortSignal;
  log: (line: string) => void;
}): Promise<{ handlers: Record<CloudnetFilesOrderType, OrderFn>; busy: () => boolean }> {
  const { log, signal } = d;
  const transfers = new RunnerTransfers(d.client, { signal, max: TRANSFERS_MAX });
  const files = new FilesClient({ signal });
  const store = new BackupStore(d.backupsDir);
  const journal = new BackupJournal(d.backupsDir);
  const control = ServiceControl.to(d.config.restUrl, d.credentials);
  const maintenance = new Maintenance({ control, journal });
  const saving = new Saving({ control, journal, log, signal });
  const backups = new ServiceBackups({ store, journal, control, files, saving, maintenance, log, signal });
  try {
    await journal.load();
    await store.clean();
  } catch (err) {
    // The node's other orders do not wait for this. What was under way is not known, so it is said.
    log(`What the backups left under way could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  backups.recover();
  return {
    handlers: {
      ...createFilesHandlers({
        files,
        transfers,
        cloudnetDir: d.config.cloudnetDir,
        assertKept: (service) => backups.assertKept(service),
      }),
      ...createBackupHandlers({ backups, store, transfers }),
    },
    busy: () => backups.busy,
  };
}
