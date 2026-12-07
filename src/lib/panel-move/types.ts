/**
 * Moving the panel to another machine (design 6.9): what the pages show and
 * send. Plain data, shared by the routes and the pages.
 *
 * GET  /api/admin/panel-move            → PanelMoveView
 * POST /api/admin/panel-move/prepare    PrepareRequest → PanelMoveView
 * POST /api/admin/panel-move/announce   {} → PanelMoveView (the new address again, to nodes not reached)
 * POST /api/admin/panel-move/end        {} → PanelMoveView (ends maintenance: cancels a prepared move, or after a restore)
 *
 * All four need `admin.system`.
 */

/** How the servers of this machine travel. */
export type MoveServersWay =
  /** Every server is on a node already (or is moved there first: "empty this host"). */
  | "nodes"
  /** The export packs the whole data and backup folder (`--include-local-servers`). */
  | "include-local";

export type MoveAddress = { mode: "same" } | { mode: "new"; url: string };

export interface PrepareRequest {
  address: MoveAddress;
  servers: MoveServersWay;
  /** One entry per leftover folder the view listed: whether it travels. */
  leftovers: { name: string; travels: boolean }[];
}

export interface MoveModule {
  moduleId: string;
  name: string;
  version: string;
  status: string;
  /** Its image is built here from a repository: it travels in the bundle. */
  builtLocally: boolean;
  /** Its named volumes (`aethera-mod-<id>-<name>`): they travel as they are. */
  volumes: string[];
  /** Its own database in the panel's MongoDB, if it has one: travels with the database. */
  database: string | null;
}

/** A folder in the data folder that no server claims (a deleted server's, or one moved aside). */
export interface MoveLeftover {
  name: string;
  /** null: its size could not be read. */
  bytes: number | null;
  /** What was chosen when the move was prepared; true until then. */
  travels: boolean;
}

export interface MoveLocalBackup {
  id: string;
  serverId: string;
  /** null when the server was deleted. */
  serverName: string | null;
  file: string;
  /** null: the file is not there. */
  bytes: number | null;
}

export interface MoveNode {
  id: string;
  name: string;
  online: boolean;
}

export interface MaintenanceView {
  since: string;
  /** "move": a move was prepared here. "restored": this panel came from a bundle. "resumed": the old panel was started again. */
  reason: "move" | "restored" | "resumed";
}

export interface PreparedView {
  at: string;
  byName: string | null;
  address: MoveAddress;
  servers: MoveServersWay;
  leftovers: { name: string; travels: boolean }[];
  /** Names of the nodes that took the new address, and of those not reached (offline). Empty for "same". */
  announced: { taken: string[]; notReached: string[] };
  /**
   * Set by `aethera-migrate export` once it wrote a bundle (seen only after a
   * resume, or when the panel was started again by hand). From then on the
   * move cannot be cancelled: only RESUME_COMMAND takes this panel back.
   */
  exportedAt: string | null;
}

/**
 * Takes the old panel back after an export, on its own machine in the
 * install folder: it raises the generation, so nodes that saw a restored
 * panel follow this one again.
 */
export const RESUME_COMMAND = "sudo bash aethera-migrate.sh resume";

export interface PrepareView {
  checks: {
    /** Backup jobs waiting or running, and modules being installed, updated or removed. */
    jobsRunning: number;
    /** Servers on this machine (they need a node, or `--include-local-servers`). */
    localServers: { id: string; name: string; projectKey: string }[];
    /** Server moves whose source copy waits for a confirmation. null: not known on this panel. */
    serverMovesPending: number | null;
  };
  modules: MoveModule[];
  travels: {
    /** User uploads (panel storage). */
    uploads: { count: number; bytes: number };
    /** Imported backup archives (panel storage). */
    imports: { count: number; bytes: number };
    /** Every backup file on this machine a record points to. */
    localBackups: MoveLocalBackup[];
  };
  leftovers: MoveLeftover[];
  address: {
    /** APP_PUBLIC_URL, if set. */
    current: string | null;
    /** A Cloudflare tunnel is configured: its address travels with the token. */
    tunnel: boolean;
  };
  nodes: MoveNode[];
  prepared: PreparedView | null;
  /** The commands to fetch and run the export on this machine, in the install folder. */
  exportCommand: string;
  /** The command that restores the bundle on the new machine (the bundle's path is the owner's). */
  restoreCommand: string;
  /**
   * For a node that missed the new address: the one command to run on that
   * node. Only when the move was prepared with a new address.
   */
  pointCommand: string | null;
  panelVersion: string;
}

export type ReportCountKind =
  | "users"
  | "roles"
  | "projects"
  | "servers"
  | "blueprints"
  | "backups"
  | "userFiles"
  | "nodes"
  | "modules";

export interface ReportCount {
  what: ReportCountKind;
  bundle: number;
  now: number;
}

export interface ReportPiece {
  /** "install", "volume:<name>", "image:<module>", "data", "backup", "upload". */
  piece: string;
  files: number;
  bytes: number;
  /** Files of the bundle the restore did not find in place afterwards. */
  missing: number;
}

export type ReportModuleRepair =
  /** Its container was made again from the image in the bundle. */
  | "image"
  /** The image was not in the bundle: rebuilt from its repository, its version may have changed. */
  | "rebuilt"
  /** The image was not in the bundle: pulled again from its registry, its version may have changed. */
  | "pulled"
  | "failed"
  /** Still being repaired. */
  | "pending"
  /** Not a docker module: it has no container to make again. */
  | "none";

export interface ReportModule {
  moduleId: string;
  name: string;
  repair: ReportModuleRepair;
  healthy: boolean;
  /** Stopped on purpose: kept stopped, and not checked for health. */
  stopped?: boolean;
  message: string | null;
}

export type ReportDifference =
  | { kind: "count"; what: ReportCountKind; bundle: number; now: number }
  | { kind: "piece"; piece: string; missing: number }
  | { kind: "backupFile"; id: string; file: string }
  | { kind: "userFile"; id: string; name: string }
  | { kind: "runner"; id: string; name: string }
  | { kind: "module"; moduleId: string; name: string; repair: ReportModuleRepair; healthy: boolean; stopped?: boolean };

export interface RestoreReport {
  restoredAt: string;
  bundleCreatedAt: string;
  panelVersion: string;
  /** The generation of the old panel, and this one's (higher). */
  fromGeneration: number;
  generation: number;
  includeLocalServers: boolean;
  /** A runner runs on this machine: the panel's own host is switched off. */
  localHostOff: boolean;
  counts: ReportCount[];
  pieces: ReportPiece[];
  runners: MoveNode[];
  modules: ReportModule[];
  /** Everything that is not as the bundle said; empty when all is well. */
  differences: ReportDifference[];
  /** When maintenance was ended after this restore, and by whom. */
  ended: { at: string; byName: string | null } | null;
}

export interface PanelMoveView {
  maintenance: MaintenanceView | null;
  prepare: PrepareView;
  /** Only on a panel restored from a bundle. */
  report: RestoreReport | null;
}

/** What every page needs to show the maintenance notice. */
export interface MaintenanceNotice {
  since: string;
  reason: MaintenanceView["reason"];
}
