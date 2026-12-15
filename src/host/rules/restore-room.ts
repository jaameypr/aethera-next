/**
 * What a restore is refused with when the disk of the server's host has not
 * room for what the archive unpacks to, with the margin a disk keeps free.
 * The host says it (the backup worker, before anything is unpacked); the
 * pages know it and say it in the user's language. Nothing is imported here.
 */
export const RESTORE_NO_ROOM_TEXT = "Not enough free space on the server's disk to restore this backup";

/**
 * The same, on a copy-on-write disk (btrfs, XFS with reflink, ZFS) where the
 * archive would fit if what the files it writes over take now were freed as
 * they are written: there it may not be (a reflinked copy, a snapshot), so
 * they are counted whole. Deleting them first frees it.
 */
export const RESTORE_NO_ROOM_COW_TEXT =
  "Not enough free space on the server's disk to restore this backup over the files that are there: " +
  "its file system may keep what they take while they are written over";
