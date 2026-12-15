import type { RoomFigures } from "../errors";

/**
 * How a disk without room is named, and its figures as a log says them: the
 * host's own, and the panel's for a node of it. It imports no more than a
 * type: it is bundled into the panel, the node runner and the backup worker.
 */

/** What a refusal for want of room is named for the page that says it in the user's language. */
export const NO_DISK_ROOM = "NO_DISK_ROOM";
/** The same of a node's, as the panel names it: the page says whose disk is full. */
export const NODE_NO_DISK_ROOM = "NODE_NO_DISK_ROOM";

const MIB = 1024 * 1024;

export function roomText({ unit, needed, free, promised }: RoomFigures): string {
  if (unit === "inodes") {
    return (
      `${needed} inodes needed (with room to spare), ${free} free` +
      (promised > 0 ? `, ${promised} of them promised to restores under way` : "")
    );
  }
  return (
    `${Math.ceil(needed / MIB)} MiB needed (with room to spare), ${Math.floor(free / MIB)} MiB free` +
    (promised > 0 ? `, ${Math.ceil(promised / MIB)} MiB of it promised to uploads and jobs under way` : "")
  );
}
