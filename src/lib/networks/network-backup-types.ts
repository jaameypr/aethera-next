/**
 * The backups of a network's static services as the panel's routes answer
 * them (#61), and the limits of what is kept. Nothing but types and numbers,
 * so client components may import this file.
 */

/** Backups kept of each service, and days they are kept, at most. */
export const BACKUP_KEEP_MAX = 500;
export const BACKUP_DAYS_MAX = 3650;

export interface BackupRow {
  id: string;
  service: string;
  state: "creating" | "ready" | "failed" | "missing";
  /** Why it failed: a code, shown by its text. */
  error: string | null;
  /** Of the archive. */
  size: number;
  /** Unpacked. */
  bytes: number;
  /** Links and special files that are not in it, and files that went while they were read. */
  skipped: number;
  /** Files that got shorter while they were read: in it, but not as they were. */
  cut: number;
  saved: "saved" | "unconfirmed" | "stopped" | "none" | null;
  createdAt: string;
  /** null: made by a user who is gone, or not through this panel. */
  createdBy: string | null;
  node: { name: string; reachable: boolean; removed: boolean };
  restore: {
    state: "running" | "done" | "failed" | "unknown";
    at: string;
    started: boolean | null;
    error: string | null;
    /** What the node gave up on after hours of trying, and a person has to do: start the service, and end the maintenance of this game mode. */
    left: { start: boolean; maintenance: string | null } | null;
  } | null;
}

/** A node that could not say which backups it has, and why: a code. */
export interface BackupProblem {
  node: string;
  code: string;
}

/** A service that is on `node` now, with backups on other nodes: those cannot be put back into it there. */
export interface BackupsElsewhere {
  service: string;
  node: string;
  backupsOn: string[];
}

/** What is kept of each static service's backups; null: no limit. */
export interface BackupRule {
  keep: number | null;
  days: number | null;
}

/** GET /api/networks/<key>/backups */
export interface BackupsAnswer {
  backups: BackupRow[];
  /** There are older ones that are not in the answer. */
  more: boolean;
  rule: BackupRule;
  problems: BackupProblem[];
  elsewhere: BackupsElsewhere[];
}
