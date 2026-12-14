import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import {
  PanelMoveModel,
  type IPanelMove,
  type IPreparedMove,
  type IRestoreRecord,
  type MaintenanceReason,
} from "@/lib/db/models/panel-move";
import { ServerModel } from "@/lib/db/models/server";
import { BackupModel } from "@/lib/db/models/backup";
import { UserFileModel } from "@/lib/db/models/user-file";
import { InstalledModuleModel } from "@/lib/db/models/installed-module";
import { NodeModel } from "@/lib/db/models/node";
import { UserModel } from "@/lib/db/models/user";
import { RoleModel } from "@/lib/db/models/role";
import { ProjectModel } from "@/lib/db/models/project";
import { BlueprintModel } from "@/lib/db/models/blueprint";
import { ProjectLogModel, NODES_LOG_KEY, type ProjectLogAction } from "@/lib/db/models/project-log";
import { badRequest, conflict } from "@/lib/api/errors";
import type { ModuleManifest } from "@/lib/api/types";
import {
  backupLocation,
  getLocalHost,
  LOCAL_HOST_ID,
  localDataFolders,
  localHostOff,
  onHost,
  panelStore,
  uploadName,
} from "@/lib/hosts";
import { isPanelUrl, signAnnouncement, type SignedAnnouncement } from "@/host/protocol/messages";
import { getPanelIdentity } from "@/lib/nodes/identity";
import { isOnline, onNodeConnected } from "@/lib/nodes/presence";
import { sendOrder } from "@/lib/nodes/outbox";
import { countInFlight } from "@/lib/services/app-update.service";
import { activeMoveCount, movesAwaitingConfirmation } from "@/lib/services/server-move.service";
import {
  checkModuleHealth,
  reinstallModule,
  stopModule,
  type ModuleImageWay,
} from "@/lib/services/module-manager.service";
import { setMaintenance } from "@/lib/services/maintenance";
import { APP_VERSION } from "@/lib/version";
import { RESUME_COMMAND } from "@/lib/panel-move/types";
import type {
  MaintenanceView,
  MoveAddress,
  MoveLocalBackup,
  MoveModule,
  MoveNode,
  MoveServersWay,
  PanelMoveView,
  PrepareView,
  PreparedView,
  ReportCount,
  ReportCountKind,
  ReportDifference,
  ReportModule,
  RestoreReport,
} from "@/lib/panel-move/types";

/**
 * Moving the panel to another machine (design 6.9).
 *
 * The admin prepares the move here: the checks, what travels, whether the
 * address stays. Preparing puts the panel into maintenance. The export and
 * the restore are shell scripts on the machines (aethera-migrate.sh and
 * install.sh --restore); what they leave in the database is read back here
 * as the report of the restore. Only an admin ends maintenance.
 */

const KEY = "panel";

/** How long the panel waits for a node to take the new address. */
const ANNOUNCE_TIMEOUT_MS = 15_000;

const REPO_RAW = "https://raw.githubusercontent.com/jaameypr/aethera-next";

// ---------------------------------------------------------------------------
// The link to moving servers off this machine (stage 6)
// ---------------------------------------------------------------------------

/**
 * Leftovers of server moves that wait for a confirmation or a cleanup:
 * copies left behind on a host, and archives a run of "empty this host"
 * moved. A move of the panel waits until there are none.
 */
export async function serverMovesAwaitingConfirmation(): Promise<number> {
  return movesAwaitingConfirmation();
}

/** Where "Empty this host" is: Admin → Nodes. */
export const EMPTY_HOST_PAGE = "/admin/nodes";

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

type MoveDoc = Pick<IPanelMove, "maintenance" | "prepared" | "exported" | "restore">;

async function readDoc(): Promise<MoveDoc> {
  await connectDB();
  const doc = await PanelMoveModel.findOne({ key: KEY }).lean<MoveDoc>();
  return doc ?? { maintenance: null, prepared: null, exported: null, restore: null };
}

async function nameOf(id: unknown): Promise<string | null> {
  if (!id || !mongoose.isValidObjectId(id)) return null;
  const user = await UserModel.findById(id).select("username").lean<{ username: string }>();
  return user?.username ?? null;
}

const iso = (d: unknown): string => new Date(d as string | number | Date).toISOString();

/** The ref of the scripts that belong to this panel's version. */
function scriptRef(): string {
  return /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(APP_VERSION) && APP_VERSION !== "0.0.0"
    ? `v${APP_VERSION}`
    : "master";
}

export function exportCommand(): string {
  return `curl -fsSL ${REPO_RAW}/${scriptRef()}/aethera-migrate.sh -o aethera-migrate.sh && sudo bash aethera-migrate.sh export`;
}

/**
 * install.sh of this panel's version, run with the same ref: it fetches
 * aethera-migrate.sh from there too, not from master.
 */
export function restoreCommand(): string {
  const ref = scriptRef();
  return `curl -fsSL ${REPO_RAW}/${ref}/install.sh -o install.sh && sudo AETHERA_REF=${ref} bash install.sh --restore <bundle-file>`;
}

/**
 * The one command for a node that missed the new address. It is a servers
 * node's (its runner runs in Docker); a CloudNet node's own `point` command
 * comes with its install (#65).
 */
export function pointCommand(url: string): string {
  return `docker exec aethera-runner node /opt/aethera-runner/runner.cjs point ${url}`;
}

async function activeNodes(): Promise<MoveNode[]> {
  const docs = await NodeModel.find({ state: "active" })
    .select("name lastSeenAt")
    .sort({ name: 1 })
    .lean<{ _id: mongoose.Types.ObjectId; name: string; lastSeenAt?: Date | null }[]>();
  return docs.map((n) => {
    const id = n._id.toString();
    return { id, name: n.name, online: isOnline(id, n.lastSeenAt ?? null) };
  });
}

function manifestOf(doc: { manifest?: unknown }): ModuleManifest {
  return (doc.manifest ?? {}) as ModuleManifest;
}

async function listModules(): Promise<MoveModule[]> {
  const docs = await InstalledModuleModel.find()
    .sort({ moduleId: 1 })
    .lean<{ moduleId: string; name: string; version: string; status: string; type: string; manifest: unknown }[]>();
  return docs.map((m) => {
    const manifest = manifestOf(m);
    const id = manifest.id ?? m.moduleId;
    return {
      moduleId: m.moduleId,
      name: m.name,
      version: m.version,
      status: m.status,
      builtLocally: m.type === "docker" && !manifest.docker?.image && !!manifest.docker?.build,
      volumes: Object.keys(manifest.docker?.volumes ?? {}).map((name) => `aethera-mod-${id}-${name}`),
      database: manifest.database?.name ?? null,
    };
  });
}

async function localServers(): Promise<{ id: string; name: string; projectKey: string; identifier: string }[]> {
  const docs = await ServerModel.find(onHost(LOCAL_HOST_ID))
    .select("name projectKey identifier")
    .sort({ projectKey: 1, name: 1 })
    .lean<{ _id: mongoose.Types.ObjectId; name: string; projectKey: string; identifier: string }[]>();
  return docs.map((s) => ({ id: s._id.toString(), name: s.name, projectKey: s.projectKey, identifier: s.identifier }));
}

/**
 * The folders of the data folder that no server claims. A server on a node
 * claims its folder name too: a runner on this machine uses the panel's
 * folders by default, and its servers' folders are not leftovers.
 */
async function leftoverFolders(): Promise<{ name: string; bytes: number | null }[]> {
  const claimed = new Set<string>();
  const servers = await ServerModel.find()
    .select("projectKey identifier")
    .lean<{ projectKey: string; identifier: string }[]>();
  for (const s of servers) {
    claimed.add(`${s.projectKey}-${s.identifier}`);
    // A folder of the older naming (see server-folders.service).
    claimed.add(s.identifier);
  }
  return localDataFolders(claimed);
}

async function archiveSize(path: string): Promise<number | null> {
  try {
    return await getLocalHost().backups.size(backupLocation({ path }));
  } catch {
    return null;
  }
}

async function localBackupFiles(): Promise<{ localBackups: MoveLocalBackup[]; imports: { count: number; bytes: number } }> {
  const docs = await BackupModel.find({ ...onHost(LOCAL_HOST_ID), status: "completed" })
    .select("serverId path filename size strategy")
    .sort({ createdAt: 1 })
    .lean<{ _id: mongoose.Types.ObjectId; serverId: mongoose.Types.ObjectId; path: string; filename: string; size: number; strategy: string }[]>();
  const serverIds = [...new Set(docs.map((d) => String(d.serverId)))].filter((id) => mongoose.isValidObjectId(id));
  const names = new Map(
    (await ServerModel.find({ _id: { $in: serverIds } }).select("name").lean<{ _id: mongoose.Types.ObjectId; name: string }[]>()).map(
      (s) => [s._id.toString(), s.name],
    ),
  );
  const localBackups: MoveLocalBackup[] = [];
  const imports = { count: 0, bytes: 0 };
  for (const d of docs) {
    if (d.strategy === "import") {
      imports.count += 1;
      imports.bytes += d.size ?? 0;
      continue;
    }
    localBackups.push({
      id: d._id.toString(),
      serverId: String(d.serverId),
      serverName: names.get(String(d.serverId)) ?? null,
      file: d.filename,
      bytes: await archiveSize(d.path),
    });
  }
  return { localBackups, imports };
}

async function uploadsSummary(): Promise<{ count: number; bytes: number }> {
  const [row] = await UserFileModel.aggregate<{ count: number; bytes: number }>([
    { $group: { _id: null, count: { $sum: 1 }, bytes: { $sum: "$sizeBytes" } } },
  ]);
  return { count: row?.count ?? 0, bytes: row?.bytes ?? 0 };
}

function addressOf(prepared: IPreparedMove): MoveAddress {
  return prepared.address.mode === "new" && prepared.address.url
    ? { mode: "new", url: prepared.address.url }
    : { mode: "same" };
}

async function preparedView(doc: MoveDoc, nodes: MoveNode[]): Promise<PreparedView | null> {
  const p = doc.prepared;
  if (!p) return null;
  const address = addressOf(p);
  const taken = new Set(p.announcedTo ?? []);
  return {
    at: iso(p.at),
    byName: await nameOf(p.by),
    address,
    servers: p.servers,
    leftovers: (p.leftovers ?? []).map((l) => ({ name: l.name, travels: l.travels })),
    announced:
      address.mode === "new"
        ? {
            taken: nodes.filter((n) => taken.has(n.id)).map((n) => n.name),
            notReached: nodes.filter((n) => !taken.has(n.id)).map((n) => n.name),
          }
        : { taken: [], notReached: [] },
    exportedAt: doc.exported?.at ? iso(doc.exported.at) : null,
  };
}

async function prepareView(doc: MoveDoc): Promise<PrepareView> {
  const nodes = await activeNodes();
  const [jobsRunning, servers, serverMovesPending, modules, backups, uploads, folders] = await Promise.all([
    countInFlight(),
    localServers(),
    serverMovesAwaitingConfirmation(),
    listModules(),
    localBackupFiles(),
    uploadsSummary(),
    leftoverFolders(),
  ]);
  const chosen = new Map((doc.prepared?.leftovers ?? []).map((l) => [l.name, l.travels]));
  const prepared = await preparedView(doc, nodes);
  return {
    checks: {
      jobsRunning,
      localServers: servers.map(({ id, name, projectKey }) => ({ id, name, projectKey })),
      serverMovesPending,
    },
    modules,
    travels: { uploads, imports: backups.imports, localBackups: backups.localBackups },
    leftovers: folders.map((f) => ({ name: f.name, bytes: f.bytes, travels: chosen.get(f.name) ?? true })),
    address: {
      current: process.env.APP_PUBLIC_URL?.trim() || null,
      tunnel: !!process.env.TUNNEL_TOKEN?.trim(),
    },
    nodes,
    prepared,
    exportCommand: exportCommand(),
    restoreCommand: restoreCommand(),
    pointCommand: prepared?.address.mode === "new" ? pointCommand(prepared.address.url) : null,
    panelVersion: APP_VERSION,
  };
}

function maintenanceView(doc: MoveDoc): MaintenanceView | null {
  const m = doc.maintenance;
  if (!m?.since || !m.reason) return null;
  return { since: iso(m.since), reason: m.reason };
}

// ---------------------------------------------------------------------------
// The report of a restore
// ---------------------------------------------------------------------------

const COUNT_KINDS: ReportCountKind[] = [
  "users",
  "roles",
  "projects",
  "servers",
  "blueprints",
  "backups",
  "userFiles",
  "nodes",
  "modules",
];

/**
 * What is in the database now, counted as the export counted the old one
 * (aethera-migrate.sh). Uploads expire on their own: only those that have
 * not expired yet are compared, on both sides.
 */
async function countsNow(record: IRestoreRecord, now: Date): Promise<ReportCount[]> {
  const bundle = (record.counts ?? {}) as Record<string, unknown>;
  const live: Record<ReportCountKind, number> = {
    users: await UserModel.countDocuments(),
    roles: await RoleModel.countDocuments(),
    projects: await ProjectModel.countDocuments(),
    servers: await ServerModel.countDocuments(),
    blueprints: await BlueprintModel.countDocuments(),
    backups: await BackupModel.countDocuments(),
    userFiles: await UserFileModel.countDocuments({ expiresAt: { $gt: now } }),
    nodes: await NodeModel.countDocuments({ state: "active" }),
    modules: await InstalledModuleModel.countDocuments(),
  };
  const expiries = Array.isArray(bundle.userFileExpiries) ? (bundle.userFileExpiries as unknown[]) : null;
  return COUNT_KINDS.map((what) => {
    let inBundle = typeof bundle[what] === "number" ? (bundle[what] as number) : 0;
    if (what === "userFiles" && expiries) {
      inBundle = expiries.filter((e) => typeof e === "number" && e > now.getTime()).length;
    }
    return { what, bundle: inBundle, now: live[what] };
  });
}

async function missingBackupFiles(): Promise<{ id: string; file: string }[]> {
  const docs = await BackupModel.find({ ...onHost(LOCAL_HOST_ID), status: "completed" })
    .select("path filename")
    .lean<{ _id: mongoose.Types.ObjectId; path: string; filename: string }[]>();
  const missing: { id: string; file: string }[] = [];
  for (const d of docs) {
    if ((await archiveSize(d.path)) === null) missing.push({ id: d._id.toString(), file: d.filename });
  }
  return missing;
}

async function missingUserFiles(now: Date): Promise<{ id: string; name: string }[]> {
  const docs = await UserFileModel.find({ expiresAt: { $gt: now } })
    .select("storagePath originalFilename")
    .lean<{ _id: mongoose.Types.ObjectId; storagePath: string; originalFilename: string }[]>();
  const missing: { id: string; name: string }[] = [];
  for (const d of docs) {
    try {
      const stream = await panelStore().uploads.open(uploadName(d));
      await stream.cancel().catch(() => {});
    } catch {
      missing.push({ id: d._id.toString(), name: d.originalFilename });
    }
  }
  return missing;
}

async function reportModules(record: IRestoreRecord): Promise<ReportModule[]> {
  const docs = await InstalledModuleModel.find()
    .select("moduleId name type status errorMessage")
    .sort({ moduleId: 1 })
    .lean<{ moduleId: string; name: string; type: string; status: string; errorMessage?: string }[]>();
  const repairs = new Map((record.repairs?.modules ?? []).map((m) => [m.moduleId, m]));
  const out: ReportModule[] = [];
  for (const m of docs) {
    const repair = repairs.get(m.moduleId);
    // A module stopped on purpose stays stopped (remakeModules): nothing answers to ask.
    const stopped = m.status === "stopped";
    const health = stopped
      ? { healthy: false }
      : await checkModuleHealth(m.moduleId).catch(() => ({ healthy: false, status: m.status }));
    out.push({
      moduleId: m.moduleId,
      name: m.name,
      // Only docker modules have a container to make again.
      repair: m.type !== "docker" ? "none" : (repair?.result ?? "pending"),
      healthy: health.healthy,
      ...(stopped ? { stopped: true } : {}),
      message: repair?.message ?? (m.status === "error" ? (m.errorMessage ?? null) : null),
    });
  }
  return out;
}

/**
 * A module is a difference when it was not made again from the image in the
 * bundle (rebuilt, pulled, failed, still pending), or when it was and does
 * not answer though it runs. A module without a container never is.
 */
function moduleDiffers(m: ReportModule): boolean {
  if (m.repair === "none") return false;
  if (m.repair !== "image") return true;
  return !m.healthy && !m.stopped;
}

async function restoreReport(doc: MoveDoc): Promise<RestoreReport | null> {
  const r = doc.restore;
  if (!r) return null;
  const now = new Date();
  const [counts, runners, modules, backupFiles, userFiles] = await Promise.all([
    countsNow(r, now),
    activeNodes(),
    reportModules(r),
    missingBackupFiles(),
    missingUserFiles(now),
  ]);
  const pieces = (r.pieces ?? []).map((p) => ({ piece: p.piece, files: p.files, bytes: p.bytes, missing: p.missing }));
  const differences: ReportDifference[] = [
    ...counts.filter((c) => c.bundle !== c.now).map((c) => ({ kind: "count" as const, ...c })),
    ...pieces.filter((p) => p.missing > 0).map((p) => ({ kind: "piece" as const, piece: p.piece, missing: p.missing })),
    ...backupFiles.map((b) => ({ kind: "backupFile" as const, ...b })),
    ...userFiles.map((f) => ({ kind: "userFile" as const, ...f })),
    ...runners.filter((n) => !n.online).map((n) => ({ kind: "runner" as const, id: n.id, name: n.name })),
    ...modules.filter(moduleDiffers).map((m) => ({
      kind: "module" as const,
      moduleId: m.moduleId,
      name: m.name,
      repair: m.repair,
      healthy: m.healthy,
      ...(m.stopped ? { stopped: true } : {}),
    })),
  ];
  return {
    restoredAt: iso(r.at),
    bundleCreatedAt: iso(r.bundleCreatedAt),
    panelVersion: r.panelVersion,
    fromGeneration: r.fromGeneration,
    generation: r.generation,
    includeLocalServers: !!r.includeLocalServers,
    localHostOff: !!r.localHostOff || localHostOff(),
    counts,
    pieces,
    runners,
    modules,
    differences,
    ended: r.endedAt ? { at: iso(r.endedAt), byName: await nameOf(r.endedBy) } : null,
  };
}

export async function getPanelMoveView(): Promise<PanelMoveView> {
  const doc = await readDoc();
  const [prepare, report] = await Promise.all([prepareView(doc), restoreReport(doc)]);
  return { maintenance: maintenanceView(doc), prepare, report };
}

// ---------------------------------------------------------------------------
// Preparing
// ---------------------------------------------------------------------------

async function audit(action: ProjectLogAction, actor: string, details: Record<string, unknown>): Promise<void> {
  await ProjectLogModel.create({ projectKey: NODES_LOG_KEY, action, actor, details });
}

function parseAddress(value: unknown): MoveAddress {
  const a = value as { mode?: unknown; url?: unknown } | null;
  if (a?.mode === "same") return { mode: "same" };
  if (a?.mode === "new") {
    const url = typeof a.url === "string" ? a.url.trim().replace(/\/+$/, "") : "";
    if (!isPanelUrl(url) || new URL(url).pathname !== "/") {
      throw badRequest("The new address must be an https address without a path, like https://panel.example.com");
    }
    return { mode: "new", url };
  }
  throw badRequest("Say whether the address stays or changes");
}

function parseServersWay(value: unknown): MoveServersWay {
  if (value === "nodes" || value === "include-local") return value;
  throw badRequest("Say how the servers of this machine travel");
}

function parseLeftovers(value: unknown, known: { name: string }[]): { name: string; travels: boolean }[] {
  if (value !== undefined && !Array.isArray(value)) throw badRequest("Not a list of folders");
  const asked = new Map<string, boolean>();
  for (const item of (value as unknown[] | undefined) ?? []) {
    const l = item as { name?: unknown; travels?: unknown } | null;
    if (!l || typeof l.name !== "string" || typeof l.travels !== "boolean") throw badRequest("Not a folder choice");
    if (!known.some((k) => k.name === l.name)) throw badRequest(`There is no folder "${l.name}" to choose`);
    asked.set(l.name, l.travels);
  }
  return known.map((k) => ({ name: k.name, travels: asked.get(k.name) ?? true }));
}

/** Sends the new address to one node; true when it took it. */
async function announceTo(nodeId: string, signed: SignedAnnouncement): Promise<boolean> {
  try {
    await sendOrder(nodeId, "node.announce", { announcement: signed }, ANNOUNCE_TIMEOUT_MS);
    return true;
  } catch (err) {
    console.warn(`[panel-move] Node ${nodeId} did not take the new address:`, err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * The move prepared on this panel, with a new address to announce, or null.
 * On a restored panel, a move prepared before the restore is the old
 * panel's: it came along in the bundle, is over, and is never announced
 * from here (its generation is lower than this panel's). A move prepared
 * here comes after the maintenance of the restore ended.
 */
function moveToAnnounce(doc: MoveDoc): IPreparedMove | null {
  const p = doc.prepared;
  if (!p || p.address.mode !== "new" || !p.announcement) return null;
  const r = doc.restore;
  if (r && !(r.endedAt && new Date(p.at).getTime() > new Date(r.endedAt).getTime())) return null;
  return p;
}

/** The new address to every active node that has not taken it yet. */
async function announceToNodes(): Promise<void> {
  const doc = await readDoc();
  const p = moveToAnnounce(doc);
  if (!p) return;
  const done = new Set(p.announcedTo ?? []);
  const nodes = (await activeNodes()).filter((n) => !done.has(n.id) && n.online);
  const results = await Promise.all(nodes.map(async (n) => ((await announceTo(n.id, p.announcement!)) ? n.id : null)));
  const taken = results.filter((id): id is string => id !== null);
  if (taken.length) {
    await PanelMoveModel.updateOne(
      { key: KEY, "prepared.at": p.at },
      { $addToSet: { "prepared.announcedTo": { $each: taken } } },
    );
  }
}

export async function prepareMove(actorId: string, body: unknown): Promise<PanelMoveView> {
  const doc = await readDoc();
  if (doc.maintenance) {
    throw conflict(
      doc.prepared
        ? "A move is prepared already: cancel it first"
        : "The panel is in maintenance: end it first",
    );
  }
  const req = (body ?? {}) as { address?: unknown; servers?: unknown; leftovers?: unknown };
  const address = parseAddress(req.address);
  const servers = parseServersWay(req.servers);

  // The checks, made now and not taken from the page.
  if ((await activeMoveCount()) > 0) {
    throw conflict("Servers are moving between hosts, or a host is being emptied: wait until that has finished");
  }
  if ((await countInFlight()) > 0) {
    throw conflict("Jobs are running: wait until every backup and module job has finished");
  }
  if (servers === "nodes" && (await localServers()).length > 0) {
    throw conflict("Servers are still on this machine: move them to a node, or export them with the panel");
  }
  if ((await serverMovesAwaitingConfirmation()) > 0) {
    throw conflict("A server move waits for its confirmation: confirm or cancel it first (Admin → Nodes)");
  }
  const leftovers = parseLeftovers(req.leftovers, await leftoverFolders());

  let announcement: SignedAnnouncement | null = null;
  let issuedAt: number | null = null;
  if (address.mode === "new") {
    const identity = await getPanelIdentity();
    issuedAt = Date.now();
    announcement = signAnnouncement(identity.privateKey, {
      url: address.url,
      generation: identity.generation,
      issuedAt,
    });
  }

  const prepared: IPreparedMove = {
    at: new Date(),
    by: new mongoose.Types.ObjectId(actorId),
    address: { mode: address.mode, url: address.mode === "new" ? address.url : null, issuedAt },
    announcement,
    servers,
    leftovers,
    announcedTo: [],
    panelVersion: APP_VERSION,
  };
  await connectDB();
  await PanelMoveModel.updateOne(
    { key: KEY },
    { $set: { prepared, exported: null } },
    { upsert: true },
  );
  await setMaintenance({ reason: "move", by: actorId });
  await audit("PANEL_MOVE_PREPARED", actorId, {
    address: address.mode,
    ...(address.mode === "new" ? { url: address.url } : {}),
    servers,
    leftoversTravelling: leftovers.filter((l) => l.travels).length,
    leftoversStaying: leftovers.filter((l) => !l.travels).length,
  });

  await announceToNodes();
  return getPanelMoveView();
}

/** The new address again, to the nodes that did not take it yet. */
export async function announceAgain(): Promise<PanelMoveView> {
  const doc = await readDoc();
  if (!moveToAnnounce(doc)) {
    throw conflict(
      doc.prepared && doc.restore
        ? "The move in this panel's database is the one this panel was restored from: it is over, and not announced again"
        : "No move with a new address is prepared",
    );
  }
  await announceToNodes();
  return getPanelMoveView();
}

// ---------------------------------------------------------------------------
// Ending maintenance
// ---------------------------------------------------------------------------

/**
 * Once the export wrote a bundle, a panel restored from it may run already
 * and take the nodes. Cancelling would leave two panels that both take
 * changes. Only resume takes this panel back: it raises the generation.
 */
const EXPORTED_NO_CANCEL =
  "The export wrote a bundle already, so the move cannot be cancelled here. " +
  `To use this panel again, run \`${RESUME_COMMAND}\` on this machine, in the install folder: ` +
  "it raises the panel's generation, so the nodes follow this panel again. Then end maintenance here.";

export async function endMaintenance(actorId: string): Promise<PanelMoveView> {
  const doc = await readDoc();
  const reason: MaintenanceReason | undefined = doc.maintenance?.reason;
  if (!reason) throw conflict("The panel is not in maintenance");
  if (reason === "move" && doc.exported) throw conflict(EXPORTED_NO_CANCEL);

  // The move is over: a cancelled one, the old panel that took over again
  // (resumed), or the one this panel was restored from (it came along in
  // the bundle).
  const set: Record<string, unknown> = { prepared: null, exported: null };
  if (reason === "restored") {
    set["restore.endedAt"] = new Date();
    set["restore.endedBy"] = new mongoose.Types.ObjectId(actorId);
  }
  await PanelMoveModel.updateOne({ key: KEY }, { $set: set });
  await setMaintenance(null);
  await audit("PANEL_MAINTENANCE_ENDED", actorId, {
    reason: reason === "move" ? "cancelled" : reason,
  });
  return getPanelMoveView();
}

// ---------------------------------------------------------------------------
// Nodes that come back while a move with a new address is prepared
// ---------------------------------------------------------------------------

declare global {
  var aetheraPanelMoveAnnouncer: (() => void) | undefined;
}

/**
 * A node whose runner connects while a move with a new address is prepared
 * gets the address then. Called once when the panel starts.
 */
export function startPanelMoveAnnouncer(): void {
  if (globalThis.aetheraPanelMoveAnnouncer) return;
  // Every node takes the new address, a CloudNet node too (node.announce is a shared order).
  globalThis.aetheraPanelMoveAnnouncer = onNodeConnected(
    async (nodeId) => {
      try {
        const doc = await readDoc();
        const p = moveToAnnounce(doc);
        if (!p?.announcement || (p.announcedTo ?? []).includes(nodeId)) return;
        if (await announceTo(nodeId, p.announcement)) {
          await PanelMoveModel.updateOne(
            { key: KEY, "prepared.at": p.at },
            { $addToSet: { "prepared.announcedTo": nodeId } },
          );
        }
      } catch (err) {
        console.warn("[panel-move] Announcing the new address to a node that came back failed:", err);
      }
    },
    { roles: ["servers", "cloudnet"] },
  );
}

// ---------------------------------------------------------------------------
// The first start on the new machine
// ---------------------------------------------------------------------------

/**
 * On the first start of a panel restored from a bundle: the containers of the
 * old machine are not here. The servers of this machine forget theirs (they
 * are made again when started), and every module's container is made again
 * from its stored settings, from the image that came in the bundle; a module
 * whose image is missing is rebuilt from its repository, or pulled again
 * when it names its image. Done once; a start that died half way does it
 * again.
 */
export async function repairAfterRestore(): Promise<void> {
  if (await forgetOldContainers()) await remakeModules();
}

async function repairsDue(): Promise<boolean> {
  await connectDB();
  const doc = await PanelMoveModel.findOne({ key: KEY }).select("restore").lean<MoveDoc>();
  return !!doc?.restore && !doc.restore.repairs?.at;
}

/**
 * The first half, before anything compares servers with Docker: the servers
 * of this machine forget the containers of the old one. True when the panel
 * was restored and its repairs are not done yet.
 */
export async function forgetOldContainers(): Promise<boolean> {
  if (!(await repairsDue())) return false;

  const startedAt = new Date();
  const cleared = await ServerModel.updateMany(
    { ...onHost(LOCAL_HOST_ID), $or: [{ containerId: { $exists: true } }, { status: { $ne: "stopped" } }] },
    { $unset: { containerId: 1, containerStatus: 1 }, $set: { status: "stopped" } },
  );
  await PanelMoveModel.updateOne(
    { key: KEY },
    {
      $set: {
        "restore.repairs": { startedAt, at: null, containerIdsCleared: cleared.modifiedCount, modules: [] },
      },
    },
  );
  console.log(`[panel-move] Restored panel: ${cleared.modifiedCount} server(s) of this machine forgot their old container`);
  return true;
}

/**
 * The second half: every module's container made again. A module that was
 * stopped on purpose is stopped again once its container is made (making
 * one starts it). Takes a while; not awaited at start.
 */
export async function remakeModules(): Promise<void> {
  if (!(await repairsDue())) return;
  const modules = await InstalledModuleModel.find({ type: "docker" })
    .select("moduleId status")
    .sort({ moduleId: 1 })
    .lean<{ moduleId: string; status: string }[]>();
  const results: { moduleId: string; result: ModuleImageWay | "failed"; message: string | null }[] = [];
  for (const { moduleId, status } of modules) {
    let how: ModuleImageWay | null = null;
    try {
      await reinstallModule(moduleId, { reuseLocalImage: true, onImage: (way) => (how = way) });
      if (status === "stopped") await stopModule(moduleId);
      results.push({ moduleId, result: how ?? "image", message: null });
    } catch (err) {
      results.push({ moduleId, result: "failed", message: err instanceof Error ? err.message : String(err) });
    }
    const last = results[results.length - 1];
    if (last.result === "rebuilt") {
      console.warn(`[panel-move] Module ${moduleId}: its image was not in the bundle; rebuilt from its repository, its version may have changed`);
    } else if (last.result === "pulled") {
      console.warn(`[panel-move] Module ${moduleId}: its image was not in the bundle; pulled again from its registry, its version may have changed`);
    } else if (last.result === "failed") {
      console.warn(`[panel-move] Module ${moduleId} could not be made again: ${last.message}`);
    }
    await PanelMoveModel.updateOne({ key: KEY }, { $set: { "restore.repairs.modules": results } });
  }
  await PanelMoveModel.updateOne({ key: KEY }, { $set: { "restore.repairs.at": new Date() } });
}
