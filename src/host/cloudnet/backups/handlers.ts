import {
  noArguments,
  parseBackupDownload,
  parseBackupOf,
  parseBackupOnly,
  type CloudnetFilesOrderType,
} from "../../protocol/cloudnet-files";
import { TRANSFER_MAX_BYTES } from "../../protocol/messages";
import type { OrderFn } from "../../runner/order-handler";
import type { RunnerTransfers } from "../../runner/transfer";
import { checked, webStream } from "../files/handlers";
import type { ServiceBackups } from "./jobs";
import type { BackupStore } from "./store";

export type CloudnetBackupOrder = Extract<CloudnetFilesOrderType, `cloudnet.backups.${string}`>;

export function createBackupHandlers(d: {
  backups: ServiceBackups;
  store: BackupStore;
  transfers: RunnerTransfers;
}): Record<CloudnetBackupOrder, OrderFn> {
  const { backups, store, transfers } = d;
  return {
    "cloudnet.backups.create": async (a) => {
      const { service, backup } = checked(parseBackupOf, a);
      return backups.create(service, backup);
    },
    "cloudnet.backups.list": async (a) => {
      checked(noArguments, a);
      return backups.list();
    },
    "cloudnet.backups.restore": async (a) => {
      const { service, backup } = checked(parseBackupOf, a);
      return backups.restore(service, backup);
    },
    "cloudnet.backups.remove": async (a) => {
      await backups.remove(checked(parseBackupOnly, a).backup);
    },
    "cloudnet.backups.download": async (a) => {
      const { backup, transfer } = checked(parseBackupDownload, a);
      await store.using(backup, (kept) =>
        transfers.send(transfer, webStream(store.read(kept)), { maxBytes: TRANSFER_MAX_BYTES, size: kept.size }),
      );
    },
  };
}
