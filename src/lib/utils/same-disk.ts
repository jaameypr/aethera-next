import type { DiskSpace } from "@/host/types";

/** What two looks at one disk may differ by: what was written to it between them. */
const BETWEEN_LOOKS_BYTES = 64 * 1024 * 1024;

/**
 * Whether a host's data and backup folder are on one disk, as its capacity
 * tells: the same size, and as much free but for what was written between the
 * two looks. What goes to both folders must then fit into the one free space.
 * A backup folder whose disk could not be measured counts on the data disk.
 * Two disks of one size that are as full as each other are taken for one:
 * more is asked of them than is needed, never less.
 */
export function onSameDisk(data: DiskSpace, backup: DiskSpace | null): boolean {
  if (!backup) return true;
  return data.total === backup.total && Math.abs(data.free - backup.free) <= BETWEEN_LOOKS_BYTES;
}
