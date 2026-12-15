// What is said when a backup is to be shared while a share of it runs.
// Shared by the panel's server code and its pages, so nothing is imported here.

/** What a share of a backup is refused with while another share of it runs. */
export const SHARE_RUNNING = "This backup is being shared already: try again when that share has finished";

/** The code that goes with SHARE_RUNNING in an answer. */
export const SHARE_RUNNING_CODE = "SHARE_RUNNING";
