// What is said when a backup whose record is not "completed" is to be
// restored. Shared by the panel's server code and its pages, so nothing is
// imported here.

/** What a restore of a backup that was not completed is refused with: its archive may be partial. */
export const BACKUP_NOT_COMPLETED = "The backup was not completed, so its archive may be partial: it is not restored";

/** The code that goes with BACKUP_NOT_COMPLETED in an answer. */
export const BACKUP_NOT_COMPLETED_CODE = "BACKUP_NOT_COMPLETED";

/** What a restore is refused with whose backup was moved to another place each time the restore began. */
export const BACKUP_MOVED = "The backup was moved; try again";

/** The code that goes with BACKUP_MOVED in an answer. */
export const BACKUP_MOVED_CODE = "BACKUP_MOVED";
