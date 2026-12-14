/**
 * What a restore is refused with when the disk of the server's host has not
 * room for what the archive unpacks to, with the margin a disk keeps free.
 * The host says it (the backup worker, before anything is unpacked); the
 * pages know it and say it in the user's language. Nothing is imported here.
 */
export const RESTORE_NO_ROOM_TEXT = "Not enough free space on the server's disk to restore this backup";
