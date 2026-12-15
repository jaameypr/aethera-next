import mongoose, { Schema, type Document, type Model } from "mongoose";
import type { ServerType, PackSource } from "@/lib/config/server-types";

export interface IServerAccess {
  userId: mongoose.Types.ObjectId;
  permissions: string[];
}

export interface IPackReference {
  /** CurseForge: project slug (e.g. "all-the-mods-9") */
  slug?: string;
  /** CurseForge project ID or Modrinth project ID / slug */
  projectId?: string;
  /** CurseForge file ID */
  fileId?: string;
  /** Modrinth version ID */
  versionId?: string;
  /** Modrinth: direct .mrpack download URL (from uploaded file or version) */
  mrpackUrl?: string;
  /** Panel-local upload ID — used during server creation to copy the file into /data */
  mrpackUploadId?: string;
  /** Display name of the pack as resolved */
  packName?: string;
}

/** A panel-managed mod added on top of the pack's preinstalled mods */
export interface IAdditionalMod {
  _id?: mongoose.Types.ObjectId;
  /** Where to download this mod from */
  source: "modrinth" | "curseforge";
  /** Project ID (Modrinth project ID or CurseForge project ID) */
  projectId: string;
  /** Human-readable slug (for display / CF_EXCLUDE lookup) */
  slug?: string;
  /** Display name shown in UI */
  displayName: string;
  /** Modrinth: pin to this version ID */
  versionId?: string;
  /** CurseForge: pin to this file ID */
  fileId?: string;
  addedAt: Date;
}

/**
 * A preinstalled pack mod that should be suppressed on every container start.
 * Never a one-off filesystem mutation — stored declaratively and re-applied on start.
 */
export interface IExcludedPackMod {
  _id?: mongoose.Types.ObjectId;
  /** Display name shown in UI */
  displayName: string;
  /** Project slug (for display) */
  slug?: string;
  /** Project ID (for display / CF_EXCLUDE_MODS) */
  projectId?: string;
  /**
   * CurseForge: value passed to CF_EXCLUDE_MODS (slug or project ID).
   * Example: "jei" or "238222"
   */
  cfExcludeToken?: string;
  /**
   * Modrinth: partial filename token passed to MODRINTH_EXCLUDE_FILES.
   * Example: "jei-" or "jei-1.20.1"
   */
  filenameToken?: string;
  /**
   * If true, this exclusion targets override files rather than pack files.
   * Rendered into CF_OVERRIDES_EXCLUSIONS / MODRINTH_OVERRIDES_EXCLUSIONS.
   */
  isOverride?: boolean;
  excludedAt: Date;
}

/**
 * Unexpected exits of the server process (non-zero exit code that the panel
 * did not ask for). Docker restarts the container after each one; this record
 * is what remains visible of the crash once the server is back up.
 */
export interface IServerCrash {
  /** Crashes in a row (see CRASH_STREAK_GAP_MS in the Docker event listener) */
  count: number;
  /** First crash of the current row */
  firstAt: Date;
  lastAt: Date;
  lastExitCode: number;
  /** The panel stopped the container because it kept crashing */
  halted?: boolean;
}

/** A restart that is planned for a set time (see scheduled-restart.service). */
export interface IScheduledRestart {
  at: Date;
  /** Remove the container and build a new one, instead of starting it again */
  hard: boolean;
  /** Tell the players in the game: when it is planned, and counting down */
  announce: boolean;
  /** What the players are told besides the time that is left */
  message?: string;
  /** The language the players are told in: the planner's */
  locale: "en" | "de";
  /** Who planned it. The restart is carried out in their name. */
  createdBy: mongoose.Types.ObjectId;
}

/** A server on its way to another host: which move, where to, since when. */
export interface IServerMoveMark {
  id: mongoose.Types.ObjectId;
  to: string;
  since: Date;
  /** The game port it gets there, when not its own (taken on that host, or its route is dropped there). */
  port?: number;
  /** The route name it has there, on a host that routes: kept for it on that host until it is there. */
  routeName?: string;
}

/** The kind of proxy-protocol a server's software takes (see the host's proxy-setup). */
export type ProxyKind = "paper" | "fabric" | "neoforge";

/**
 * A server reached by hostname through its host's router: the name in front
 * of the host's players' domain, and how the server is made ready for it.
 */
export interface IServerRoute {
  name: string;
  /**
   * The PROXY kind the next container is made with, settled before each
   * start (proxy.ts prepareRoute) and stored then, before the deploy: what
   * the server is to run with, not what it runs with. "none": it takes no
   * PROXY header (see `why`). What a running server has is this kind while
   * its status is "running" (or its container's `aethera.route.proxy` label).
   */
  proxy?: ProxyKind | "none";
  /** Why the proxy-protocol could not be set up. */
  why?: "loader" | "version" | "no-mod" | "modrinth-away";
  modVersion?: string;
  /** The jar's file name from Modrinth, for the add-on mark. */
  modFile?: string;
  /** "<loader>@<version>" the lookup for the add-on was for. */
  modFor?: string;
}

export interface IServer extends Document {
  _id: mongoose.Types.ObjectId;
  name: string;
  projectKey: string;
  identifier: string;
  runtime: "minecraft";
  image: string;
  tag: string;
  status: "stopped" | "starting" | "running" | "stopping" | "error";
  port: number;
  rconPort?: number;
  memory: number;
  cpus?: number; // decimal CPU cores allocated to the container (e.g. 2.0)
  maxRamMb?: number; // RAM cap enforced on updates (copied from blueprint on claim)
  maxCpus?: number; // CPU cap enforced on updates (copied from blueprint on claim)
  maxBackupStorageGb?: number; // backup storage quota in GB (copied from blueprint on claim)
  javaArgs?: string;
  env: Record<string, string>;
  properties: Record<string, string>;
  version?: string;
  /** Primary server type — replaces modLoader as the canonical field */
  serverType?: ServerType;
  /**
   * Legacy modLoader field — kept for backward compat with existing servers.
   * New code should use serverType.
   */
  modLoader?: "vanilla" | "forge" | "fabric" | "paper" | "spigot" | "purpur";
  /** Pack installation source (only for pack-driven types) */
  packSource?: PackSource;
  /** Structured pack reference for container env reconstruction */
  packReference?: IPackReference;
  /** MC version resolved from pack metadata */
  resolvedMinecraftVersion?: string;
  /** Loader type resolved from pack (e.g. "forge", "fabric") */
  resolvedLoader?: string;
  /** Loader version resolved from pack */
  resolvedLoaderVersion?: string;
  /**
   * A pack's loader as its owner set it for the PROXY protocol (the settings
   * page): where the panel could not read it from the pack, or read another.
   * Only the PROXY kind reads it, before `resolvedLoader`; nothing that is
   * installed is made from it.
   */
  proxyLoader?: string | null;
  /** Panel-added mods rendered as MODRINTH_PROJECTS / CURSEFORGE_FILES on start */
  additionalMods?: IAdditionalMod[];
  /** Pack mods suppressed via CF_EXCLUDE_MODS / MODRINTH_EXCLUDE_FILES on start */
  excludedPackMods?: IExcludedPackMod[];
  /**
   * Java version override for the itzg image (e.g. "8", "11", "17", "21").
   * Auto-detected from the resolved MC version; can be overridden manually.
   */
  javaVersion?: string;
  /**
   * The host the server is on. No value means the local host: the machine
   * the panel runs on.
   */
  host?: string;
  /**
   * `<host>:<folder name>` ("local" for the panel's machine), unique: no two
   * servers of a host have one folder. Written when a server is created or
   * moves; filled in when the panel starts. Not set for servers that share a
   * folder name from before (see server-folders.service).
   */
  folderKey?: string;
  containerId?: string;
  containerStatus?: string;
  crash?: IServerCrash;
  /**
   * The ids of the last reports of its node about it (what the node did
   * alone) that were taken: one sent again is never taken twice.
   */
  nodeReports?: string[];
  /**
   * Counts the changes that only a restart can apply (memory, version, port,
   * ...). `runningRevision` is the count the server was last started with:
   * while the two differ on a running server, a restart is pending.
   */
  configRevision?: number;
  runningRevision?: number;
  /**
   * Changes to server.properties saved while the server was up. The game
   * owns the file then, so they are written into it at the next start.
   * A list, not a map: property names contain dots ("rcon.port").
   */
  pendingProperties?: { key: string; value: string }[];
  /** A restart planned for later. Kept here so it survives a panel restart. */
  scheduledRestart?: IScheduledRestart;
  /**
   * Start this server when the host boots, even if it was stopped when the
   * host went down (see boot-start). Off unless set in the server's settings.
   *
   * Not the "autoStart" older documents carry: that was the create dialog's
   * "start immediately" tick, set for nearly every server, and is ignored.
   */
  startOnBoot: boolean;
  /**
   * Set while a backup is restored into the server (see server-restore):
   * nothing starts the server meanwhile. Cleared when the restore ends, and
   * when the panel starts.
   */
  restoringSince?: Date;
  /**
   * Set when the server is created: the values chosen then (`properties`)
   * still have to go into server.properties, also over a file a restore put
   * there before the first start. Cleared once they are written.
   */
  seedProperties?: boolean;
  /**
   * Set while the server moves to another host, or back (see
   * server-move.service): start, stop, backup and file actions are refused
   * meanwhile, and its ports and folder name count on `to` as well.
   */
  move?: IServerMoveMark | null;
  /** Reached by hostname through its host's router; none: by its own port. */
  route?: IServerRoute | null;
  /** `<host>:<route name>`, unique: no two servers of a host have one name. */
  routeKey?: string;
  /**
   * The ports the server reserves, each as `<host>:<port>/<protocol>`
   * ("local" for the panel's machine), unique: no two servers have one. They
   * are the ports its container publishes on its host, written in the same
   * write as what they come from (create, a port's change, a switch to a
   * name or back), so of two that ask for a port at once only one can have
   * it, whatever process asks. While the server moves, those it gets on the
   * target are added with its mark, and none goes until the mark does: a
   * return to the source finds its ports there still its own. Filled in when
   * the panel starts (see port-reservations).
   */
  portKeys?: string[];
  /**
   * The PROXY kind the host may have set up in the server's folder, to be
   * turned off when the server leaves it (sent as the deploy's `proxyOff`).
   * Written before the deploy that sets it up, so a start that fails or is
   * cancelled is counted too; cleared only after a deploy that turned it off
   * succeeded. Not proof that it is set up: a page shows the server's PROXY
   * state from `route.proxy` of a running server.
   */
  proxySetUp?: ProxyKind;
  /**
   * The other kinds the host may still have on in the server's folder: one
   * the server left (a loader change, a move back to a folder that had it)
   * whose turning off no deploy confirmed yet. A deploy turns one off at a
   * time (`proxyOff`); a kind leaves the list once a deploy that sent it
   * succeeded (proxyOffOf).
   */
  proxyStillOn?: ProxyKind[];
  access: IServerAccess[];
  createdAt: Date;
  updatedAt: Date;
}

const ServerAccessSchema = new Schema<IServerAccess>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    permissions: [{ type: String }],
  },
  { _id: false },
);

const PackReferenceSchema = new Schema<IPackReference>(
  {
    slug: { type: String },
    projectId: { type: String },
    fileId: { type: String },
    versionId: { type: String },
    mrpackUrl: { type: String },
    mrpackUploadId: { type: String },
    packName: { type: String },
  },
  { _id: false },
);

const AdditionalModSchema = new Schema<IAdditionalMod>(
  {
    source: { type: String, enum: ["modrinth", "curseforge"], required: true },
    projectId: { type: String, required: true },
    slug: { type: String },
    displayName: { type: String, required: true },
    versionId: { type: String },
    fileId: { type: String },
    addedAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const ExcludedPackModSchema = new Schema<IExcludedPackMod>(
  {
    displayName: { type: String, required: true },
    slug: { type: String },
    projectId: { type: String },
    cfExcludeToken: { type: String },
    filenameToken: { type: String },
    isOverride: { type: Boolean, default: false },
    excludedAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const ServerCrashSchema = new Schema<IServerCrash>(
  {
    count: { type: Number, required: true },
    firstAt: { type: Date, required: true },
    lastAt: { type: Date, required: true },
    lastExitCode: { type: Number, required: true },
    halted: { type: Boolean },
  },
  { _id: false },
);

const ScheduledRestartSchema = new Schema<IScheduledRestart>(
  {
    at: { type: Date, required: true },
    hard: { type: Boolean, default: false },
    announce: { type: Boolean, default: false },
    message: { type: String },
    locale: { type: String, enum: ["en", "de"], default: "en" },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { _id: false },
);

const SERVER_TYPES = [
  "vanilla", "paper", "spigot", "purpur",
  "forge", "fabric", "neoforge", "quilt", "curseforge", "modrinth",
] as const;

const ServerSchema = new Schema<IServer>(
  {
    name: { type: String, required: true, trim: true },
    projectKey: { type: String, required: true, index: true },
    identifier: { type: String, required: true, trim: true, lowercase: true },
    runtime: { type: String, enum: ["minecraft"], required: true },
    image: { type: String, required: true },
    tag: { type: String, required: true },
    status: {
      type: String,
      enum: ["stopped", "starting", "running", "stopping", "error"],
      default: "stopped",
    },
    port: { type: Number, required: true },
    rconPort: { type: Number },
    memory: { type: Number, required: true },
    cpus: { type: Number, min: 0.1 },
    maxRamMb: { type: Number, min: 512 },
    maxCpus: { type: Number, min: 0.1 },
    maxBackupStorageGb: { type: Number, min: 1 },
    javaArgs: { type: String },
    env: { type: Map, of: String, default: {} },
    properties: { type: Map, of: String, default: {} },
    version: { type: String },
    serverType: { type: String, enum: SERVER_TYPES },
    modLoader: {
      type: String,
      enum: ["vanilla", "forge", "fabric", "paper", "spigot", "purpur"],
    },
    packSource: { type: String, enum: ["curseforge", "modrinth"] },
    packReference: { type: PackReferenceSchema },
    resolvedMinecraftVersion: { type: String },
    resolvedLoader: { type: String },
    resolvedLoaderVersion: { type: String },
    proxyLoader: { type: String },
    additionalMods: { type: [AdditionalModSchema], default: [] },
    excludedPackMods: { type: [ExcludedPackModSchema], default: [] },
    javaVersion: { type: String },
    host: { type: String },
    folderKey: { type: String },
    containerId: { type: String },
    containerStatus: { type: String },
    crash: { type: ServerCrashSchema },
    nodeReports: { type: [String], default: undefined },
    configRevision: { type: Number },
    runningRevision: { type: Number },
    pendingProperties: {
      type: [
        new Schema(
          { key: { type: String, required: true }, value: { type: String, default: "" } },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    scheduledRestart: { type: ScheduledRestartSchema },
    startOnBoot: { type: Boolean, default: false },
    restoringSince: { type: Date },
    seedProperties: { type: Boolean },
    move: {
      type: new Schema(
        {
          id: { type: Schema.Types.ObjectId, required: true },
          to: { type: String, required: true },
          since: { type: Date, required: true },
          port: { type: Number },
          routeName: { type: String },
        },
        { _id: false },
      ),
      default: undefined,
    },
    route: {
      type: new Schema(
        {
          name: { type: String, required: true },
          proxy: { type: String, enum: ["paper", "fabric", "neoforge", "none"] },
          why: { type: String, enum: ["loader", "version", "no-mod", "modrinth-away"] },
          modVersion: { type: String },
          modFile: { type: String },
          modFor: { type: String },
        },
        { _id: false },
      ),
      default: undefined,
    },
    routeKey: { type: String },
    portKeys: { type: [String], default: undefined },
    proxySetUp: { type: String, enum: ["paper", "fabric", "neoforge"] },
    proxyStillOn: { type: [{ type: String, enum: ["paper", "fabric", "neoforge"] }], default: undefined },
    access: [ServerAccessSchema],
  },
  { timestamps: true },
);

// identifier must be unique within a project, not globally
ServerSchema.index({ projectKey: 1, identifier: 1 }, { unique: true });
// One folder name per host. Only where the key is set: servers that shared a
// name before this index existed have none and are left as they are.
ServerSchema.index(
  { folderKey: 1 },
  { unique: true, partialFilterExpression: { folderKey: { $exists: true } } },
);

// One route name per host, like the folder name.
ServerSchema.index(
  { routeKey: 1 },
  { unique: true, partialFilterExpression: { routeKey: { $exists: true } } },
);

// One server per port of a host: each key in any server's list is that
// server's alone. Only records with a key are in it (an empty list is none).
ServerSchema.index(
  { portKeys: 1 },
  { unique: true, partialFilterExpression: { portKeys: { $type: "string" } } },
);

export const ServerModel: Model<IServer> =
  mongoose.models.Server || mongoose.model<IServer>("Server", ServerSchema);
