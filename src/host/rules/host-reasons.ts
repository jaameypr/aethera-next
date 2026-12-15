/**
 * What a refusal may be named by besides its code (HostErrorDetail.reason),
 * of all a runner gives: in guard.ts, runner/transfer.ts, local/disk-room.ts,
 * local/contained-file.ts and local/files.ts. The panel takes no other name
 * from a node: a page says each in the panel's own words, and those of the
 * panel's own refusals (IMPORT_LIMIT, PORT_IN_USE) are not a node's to
 * choose. A reason a runner is to give from now on goes on this list.
 */
const HOST_REASONS: ReadonlySet<string> = new Set([
  "ADDON_NAME",
  "NODE_BUSY",
  "NO_DISK_ROOM",
  "NOT_A_PLAIN_FILE",
  "ROOM_UNKNOWN",
  "SERVER_FOLDER_ITSELF",
]);

export const isHostReason = (reason: string): boolean => HOST_REASONS.has(reason);
