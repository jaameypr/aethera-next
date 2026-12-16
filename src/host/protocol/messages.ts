import type { KeyObject } from "node:crypto";
import { b64url, fromB64url } from "./codec";
import { isPublicKey, signBytes, verifyBytes } from "./keys";
import { amount, fail, list, object, ProtocolError, stringRecord, text, whole } from "./check";
import {
  AETHERA_LABEL,
  nothing,
  parseAddonFile,
  parseAddonList,
  parseArchiveSize,
  parseRunningJobs,
  parseBackupArchive,
  parseBackupContents,
  parseBackupJobResult,
  parseBackupProgress,
  parseChecksum,
  parseFirewallState,
  parseRoutingState,
  parseDeployed,
  parseFileRead,
  parseFileTree,
  parseFolderListing,
  parseFoundTextFiles,
  parseGivenEnv,
  parseInspection,
  parseLogEntries,
  parseLogLine,
  parseMetrics,
  parsePlacedFolder,
  parsePortCheck,
  parseReceivedFolder,
  parseRestoreProgress,
  parseRunningServers,
  parseSize,
  parseSummaries,
  parseTextFileRead,
  parseTextFileWrite,
  parseUptime,
  parseHardening,
} from "./results";
import {
  isCloudnetVersion,
  parseHostMetrics,
  parsePortList,
  parseRestAnswer,
  parseRestartAnswer,
  parseUpdatingAnswer,
} from "./cloudnet";
import {
  CLOUDNET_FILES_ORDERS,
  parseBackupList,
  parseBackupMade,
  parseBackupRestored,
  parseFolderList,
  parseLinksFound,
  parseTextRead,
  parseTextWritten,
} from "./cloudnet-files";
import { parseCloudnetUpdateState } from "./cloudnet-releases";
import { parseClusterConfigAnswer, parseClusterStatus, parseStoppingAnswer } from "./cluster";
import type { HostErrorDetail, RoomFigures } from "../errors";
import type { BackupProgress, ContainerMetrics, HostCapacity, HostContainerEvent, LogLine } from "../types";
import { LOCAL_MEMORY_MIN_MB, localPortsProblem, type LocalPorts } from "../rules/local-node";

export { ProtocolError };

/**
 * What a runner and the panel say to each other.
 *
 * Every request is started by the runner (design 5.4, spike "tunnel"):
 *
 *   enroll             token + the runner's public key → the panel's key, pinned
 *   session/challenge  → a challenge the panel signed, with its generation
 *   session            the challenge signed by the runner → a short session
 *   channel            a POST-opened event stream of orders (or `orders`, a
 *                      long poll: the same orders, one batch per request)
 *   answer             what came of an order
 *   heartbeat          "still here" (liveness, at least every 20 s)
 *   events             what happened on the node, from a fixed list
 *
 * Orders are signed by the panel's key over their exact bytes. A runner opens
 * only an order its pinned key signed for its own node.
 *
 * Everything a runner sends is checked here before the panel looks at it:
 * exact fields, types, lengths and ranges. Anything else is refused.
 */

// ---------------------------------------------------------------------------
// Numbers both sides keep to
// ---------------------------------------------------------------------------

/**
 * What runner and panel speak, as one number: raised whenever an order, an
 * answer or a message changes so that the other side must know of it. A
 * runner says its own when it opens a session; one that says none is from
 * before there was a number, protocol 1. Protocol 5: a runner has a role
 * (servers or CloudNet), names it at enrollment, and the CloudNet orders;
 * serverDir.ensure names the folder it moved aside, and a report may say
 * that a server stopped from inside it was kept stopped (clean-stopped); an
 * order may ask for what a refusal names besides its code (Order.detail);
 * ports.check takes the port's protocol (TCP or UDP), and
 * backups.progress says how far a restore is that the runner still runs.
 */
export const PROTOCOL = 5;
/**
 * The oldest protocol a panel serves. A panel serves runners of its own
 * version and the one before (design 6.13): a release that changes the
 * protocol keeps the one of the release before here, unless that runner
 * cannot do what the panel asks of every node (then it is "too old", and
 * shown with the way out: update it, or revoke the node).
 */
export const PROTOCOL_MIN = 2;
/** The first protocol whose runners take the routing orders and the routing fields of a container spec. */
export const ROUTING_PROTOCOL = 3;
/** The first protocol whose runners take firewall.status. */
export const FIREWALL_PROTOCOL = 4;
/** The first protocol whose runners write an add-on as it arrives; one before collects it whole in memory. */
export const ADDON_STREAM_PROTOCOL = 5;
/** The first protocol whose runners say how far a restore is that they still run (backups.progress). */
export const RESTORE_PROGRESS_PROTOCOL = 5;
/** The first protocol whose runners take a port's protocol (UDP) in ports.check. */
export const PORT_UDP_PROTOCOL = 5;
/** The protocol of a runner that names none: every runner before PROTOCOL 2. */
export const PROTOCOL_UNNAMED = 1;

/** A session lives this long unless the runner opens a new one. */
export const SESSION_TTL_MS = 5 * 60_000;
/** The runner opens a new session this often. */
export const SESSION_RENEW_MS = 2 * 60_000;
/** A challenge must be answered within this. */
export const CHALLENGE_TTL_MS = 60_000;
/** The runner says it is there at least this often. */
export const HEARTBEAT_EVERY_MS = 20_000;
/** Without a request from the runner for this long the node is offline. */
export const NODE_OFFLINE_AFTER_MS = 60_000;
/** No byte on the order stream for this long: the connection is dead (three heartbeats). */
export const READ_TIMEOUT_MS = 45_000;
/** Headers came but no line within this: the way between buffers; long polling is used. */
export const FIRST_LINE_TIMEOUT_MS = 10_000;
/** How long the panel holds a long-poll request that has nothing to hand out. */
export const LONG_POLL_HOLD_MS = 25_000;
/** One piece of bulk data per request (Next.js cuts bodies above 10 MB behind the middleware). */
export const PIECE_BYTES = 8 * 1024 * 1024;
/** How long an answer to an order may take before the panel gives up on it, unless the order says otherwise. */
export const ORDER_TIMEOUT_MS = 30_000;
/**
 * An order as it travels (base64 of its JSON): enough for a text file of the
 * editor's size (5 MB). The event stream carries one per line.
 */
export const ORDER_MAX_CHARS = 8 * 1024 * 1024;
/** An answer to an order, as the runner posts it: the largest any order may have. */
export const ANSWER_MAX_BYTES = 8 * 1024 * 1024;
/** The answer of an order whose type is not one of LARGE_ANSWERS. */
export const ANSWER_SMALL_MAX_BYTES = 64 * 1024;
/** Events in one report, and the body that carries them. */
export const EVENTS_MAX = 500;
export const EVENTS_BODY_MAX_BYTES = 512 * 1024;
/** Stream data in one push, and the body that carries it. */
export const STREAM_PUSH_MAX_BYTES = 2 * 1024 * 1024;
export const STREAMS_MAX = 64;
/** A stream that says nothing (not even that it is open) for this long is over. */
export const STREAM_SILENT_MS = 45_000;
/** The runner says which streams are open at least this often. */
export const STREAM_ALIVE_EVERY_MS = 15_000;

export const RUNNER_ROUTES = {
  enroll: "/api/runner/enroll",
  challenge: "/api/runner/session/challenge",
  session: "/api/runner/session",
  channel: "/api/runner/channel",
  orders: "/api/runner/orders",
  heartbeat: "/api/runner/heartbeat",
  answer: "/api/runner/answer",
  events: "/api/runner/events",
  stream: "/api/runner/stream",
  report: "/api/runner/report",
  bulk: "/api/runner/bulk",
} as const;

/** The node a request is about, next to its session token (`Authorization: Bearer …`). */
export const NODE_HEADER = "x-aethera-node";
/** SHA-256 of a piece of bulk data, base64url. */
export const PIECE_HASH_HEADER = "x-aethera-sha256";
/** "1" on the last piece of a transfer. */
export const PIECE_LAST_HEADER = "x-aethera-last";
/** On the last piece: how many bytes the whole has, and its SHA-256 (base64url). */
export const TOTAL_BYTES_HEADER = "x-aethera-total-bytes";
export const TOTAL_HASH_HEADER = "x-aethera-total-sha256";
/** On the first piece a node sends, where it knows: how many bytes will come. */
export const DECLARED_SIZE_HEADER = "x-aethera-size";
/**
 * How long an order that moves a file may take at most. A transfer ends long
 * before that when either side stops: a piece that is not asked for or a
 * node that goes away ends it (see the transfer parts of panel and runner).
 */
export const TRANSFER_ORDER_TIMEOUT_MS = 6 * 60 * 60_000;
/**
 * How long a backup job (or a backup made or restored in the runner's own
 * process) may take at most. A worker that says nothing for 30 minutes is
 * ended on the node long before (local/backup-jobs.ts), and a node that
 * goes away fails it at once.
 */
export const BACKUP_JOB_ORDER_TIMEOUT_MS = 24 * 60 * 60_000;
/** Pieces of one transfer at most: 100 000 of 8 MiB are 781 GiB, more than a transfer will ever be. */
export const TRANSFER_MAX_PIECES = 100_000;
/** Bytes of one transfer at most, when nothing smaller is said. */
export const TRANSFER_MAX_BYTES = TRANSFER_MAX_PIECES * PIECE_BYTES;
/**
 * The order an answer is for, next to the answer's body: the panel knows
 * from it how large the body may be before it reads any of it.
 */
export const ORDER_HEADER = "x-aethera-order";

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

/**
 * What a node is for: running servers (in Docker), or running CloudNet. A
 * runner has one role from its enrollment on and takes only the orders of
 * its role (ordersFor); a node that names none is a servers node.
 */
export const NODE_ROLES = ["servers", "cloudnet"] as const;
export type NodeRole = (typeof NODE_ROLES)[number];

/** Orders about the node itself, which a runner of either role takes. */
export const SHARED_ORDERS = ["node.version", "node.capacity", "node.uptime", "node.announce"] as const;

/**
 * The orders of a CloudNet runner, and of no other. None drives Docker or
 * runs a command: the REST relay calls CloudNet's own REST API on 127.0.0.1
 * (protocol/cloudnet.ts), the ports and the restart go to the node's root
 * helper, which checks each port again.
 *
 *   cloudnet.rest         a RestCall → a RestAnswer
 *   cloudnet.restUpload   a BulkUpload → nothing: the bytes of a transfer,
 *                         as a file of a template
 *   cloudnet.restDownload a BulkDownload → nothing: a template's file, zip or
 *                         list, sent as a transfer
 *   cloudnet.hostMetrics  {} → HostMetrics
 *   cloudnet.restart      {} → { state: "restarting" }
 *   cloudnet.ports        {} → PortList
 *   cloudnet.openPort     a PortSpec → PortList
 *   cloudnet.closePort    a PortSpec → PortList
 *   cloudnet.update       a release's version and SHA-256s (release.ts,
 *                         parseReleasePin) → { state: "updating" }
 *   cloudnet.files.*      the files of a static service (and the links of a
 *                         template), and
 *   cloudnet.backups.*    its backups on the node (protocol/cloudnet-files.ts);
 *                         a runner from before them answers UNKNOWN_ORDER
 *   cloudnet.updateCloudnet  a CloudnetUpdateOrder (cloudnet-releases.ts) →
 *                         { state: "updating" }: CloudNet itself, in the
 *                         background
 *   cloudnet.updateState  {} → CloudnetUpdateState
 * A network over several machines (protocol/cluster.ts), all through the root
 * helper:
 *   cloudnet.cluster        {} → ClusterStatus; makes the node's WireGuard
 *                           key when it has none
 *   cloudnet.wireguard      a WireguardSpec, { off: true }, or { keep: … }: no
 *                           peer but these any more → ClusterStatus
 *   cloudnet.clusterConfig  a ClusterConfigSpec, or { local: true }
 *                           → { state: "restarting" | "saved" }
 *   cloudnet.stop           {} → { state: "stopping" }: CloudNet stops, and
 *                           stays off (a node that leaves its network)
 */
export const CLOUDNET_ORDERS = [
  "cloudnet.rest",
  "cloudnet.restUpload",
  "cloudnet.restDownload",
  "cloudnet.hostMetrics",
  "cloudnet.restart",
  "cloudnet.ports",
  "cloudnet.openPort",
  "cloudnet.closePort",
  "cloudnet.update",
  ...CLOUDNET_FILES_ORDERS,
  "cloudnet.updateCloudnet",
  "cloudnet.updateState",
  "cloudnet.cluster",
  "cloudnet.wireguard",
  "cloudnet.clusterConfig",
  "cloudnet.stop",
] as const;
export type CloudnetOrderType = (typeof CLOUDNET_ORDERS)[number];

/**
 * The orders a panel may give. There is no order to run a command: each one
 * is a call of the host interface (types.ts), a CloudNet order, or about the
 * node itself.
 */
export const ORDER_TYPES = [
  "node.version",
  "node.capacity",
  "node.uptime",
  /** The list the runner acts on alone: servers that start with the host, the crash rule. */
  "node.autonomy",
  /**
   * Whether the runner makes its servers' containers hardened
   * (AETHERA_SERVER_HARDENING of its own environment): `{ on }`. A runner from
   * before it answers UNKNOWN_ORDER: the panel then does not know.
   */
  "node.hardening",
  "containers.deploy",
  "containers.inspect",
  /**
   * The env a server's container was made with beyond its image's own. A
   * runner from before it answers UNKNOWN_ORDER: the panel then cannot tell.
   */
  "containers.givenEnv",
  "containers.start",
  "containers.stop",
  "containers.remove",
  "containers.list",
  "containers.listRunningServers",
  "containers.pullImage",
  "containers.sendLine",
  "containers.tailLogs",
  "containers.metrics",
  /** Opens a stream the runner pushes (POST stream) until `stream.stop`. */
  "containers.followLogs",
  "containers.followMetrics",
  "stream.stop",
  "ports.check",
  "serverDir.ensure",
  "serverDir.size",
  "textFiles.read",
  "textFiles.write",
  "textFiles.create",
  "textFiles.find",
  /**
   * The file manager. What is uploaded or downloaded moves as a transfer
   * (bulk routes): the order names it, the runner fetches or sends its
   * pieces, and answers once all of it went.
   */
  "files.tree",
  "files.read",
  "files.write",
  "files.remove",
  "files.move",
  "files.upload",
  "files.download",
  "files.downloadZip",
  "addons.list",
  "addons.upload",
  "addons.remove",
  "addons.setEnabled",
  "serverDir.remove",
  /**
   * Backups of the node's servers, kept in its backup folder. An order names
   * an archive by where it is in that folder ("<server id>/<file>"), never by
   * a path. A job runs in the backup worker and pushes how far it is on a
   * stream (POST stream) until it ends; an archive moves to and from the
   * panel as a transfer.
   */
  "backups.create",
  "backups.restore",
  "backups.remove",
  "backups.analyse",
  "backups.size",
  "backups.send",
  "backups.receive",
  "backups.runJob",
  "backups.running",
  /**
   * How far a restore is that the runner still runs: `{ serverId }`, answered
   * from memory. For a panel that lost sight of it (it restarted during the
   * restore, or the node was away). A runner from before it answers
   * UNKNOWN_ORDER: the panel then shows the last it saw.
   */
  "backups.progress",
  /**
   * A new address of the panel (moving it, design 6.9), signed with its key:
   * `{ announcement: SignedAnnouncement }`. The runner keeps it as another
   * address to try when the one it talks to stops answering; it does not
   * switch to it there and then.
   */
  "node.announce",
  /**
   * The runner replaces itself with the image the panel names (design 6.13):
   * `{ image }`, the panel's runner image pinned by digest, of the same
   * repository as the runner's own. It pulls it and starts a helper from it
   * that replaces the runner's container; the servers' containers are not
   * touched. Answers once the helper started, or that it runs that image.
   */
  "node.update",
  /**
   * Hostname routing of the host (types.ts, HostRouting): `routing.apply`
   * takes `{ wish }` and answers the routing state; `routing.status` and
   * `routing.restartRouter` take nothing.
   */
  "routing.apply",
  "routing.status",
  "routing.restartRouter",
  /**
   * What the node's firewall sync applied last (types.ts, FirewallState), as
   * its status.json says; off where it never ran. It takes nothing.
   */
  "firewall.status",
  // Before the transfer orders, which stay last.
  ...CLOUDNET_ORDERS,
  /**
   * A server's folder on its way to another node (a move): marked for the
   * move and listed on the first, sent from one and received on the other as
   * a transfer each, put in place there, and set aside on the first. A move
   * is named by its id, never by a path; what a move removes is only ever a
   * folder of its own, and a folder is set aside or taken out only if it
   * carries the move's mark.
   */
  "transfer.markServer",
  /** Once the move is confirmed: its mark taken out of the server's folder, if it is still the move's own. */
  "transfer.unmarkServer",
  "transfer.listServer",
  "transfer.sendServer",
  "transfer.receiveServer",
  "transfer.listReceived",
  "transfer.placeReceived",
  "transfer.withdrawPlaced",
  "transfer.discardReceived",
  "transfer.setAside",
  "transfer.restoreAside",
  "transfer.asideSize",
  "transfer.removeAside",
  "transfer.checksumArchive",
] as const;
export type OrderType = (typeof ORDER_TYPES)[number];
/** The orders of a servers runner: every order but CloudNet's. */
export type ServersOrderType = Exclude<OrderType, CloudnetOrderType>;

/**
 * The orders a runner of `role` takes: a servers runner every one but the
 * CloudNet orders (the firewall's and node.update among them), a CloudNet
 * runner the CloudNet orders and the shared ones. A set of its own each
 * time, so nobody changes what another is given.
 */
export function ordersFor(role: NodeRole): ReadonlySet<OrderType> {
  const cloudnet = new Set<OrderType>(CLOUDNET_ORDERS);
  if (role === "servers") return new Set(ORDER_TYPES.filter((type) => !cloudnet.has(type)));
  if (role === "cloudnet") return new Set<OrderType>([...SHARED_ORDERS, ...CLOUDNET_ORDERS]);
  throw new Error(`Not a role: ${String(role).slice(0, 32)}`);
}

const ROUTING_ANSWER_MAX_BYTES = 256 * 1024;

/**
 * The orders whose answer may be larger than ANSWER_SMALL_MAX_BYTES, and how
 * large: a text file of the editor's size, a log tail, a list of files or
 * containers. Every other answer is small.
 */
export const LARGE_ANSWERS: Partial<Record<OrderType, number>> = {
  "textFiles.read": ANSWER_MAX_BYTES,
  "containers.tailLogs": ANSWER_MAX_BYTES,
  "textFiles.find": 2 * 1024 * 1024,
  "containers.list": 2 * 1024 * 1024,
  "containers.listRunningServers": 2 * 1024 * 1024,
  // A spec's env takes up to 256 KiB, and the image adds its own.
  "containers.givenEnv": 1024 * 1024,
  "files.tree": ANSWER_MAX_BYTES,
  "files.read": ANSWER_MAX_BYTES,
  "addons.list": 2 * 1024 * 1024,
  "backups.analyse": ANSWER_MAX_BYTES,
  // A part for each of up to 512 entries at the top of a folder, a name of up to 255 characters each.
  "transfer.listServer": 1024 * 1024,
  "transfer.listReceived": 1024 * 1024,
  // A wish or a state with 1000 routes is over the usual 64 KiB.
  "routing.apply": ROUTING_ANSWER_MAX_BYTES,
  "routing.status": ROUTING_ANSWER_MAX_BYTES,
  "routing.restartRouter": ROUTING_ANSWER_MAX_BYTES,
  // A body of up to RELAY_BODY_MAX bytes, as JSON text: escaping makes it up to six times as long.
  "cloudnet.rest": ANSWER_MAX_BYTES,
  // 5000 names of up to 255 characters each, all of them escaped.
  "cloudnet.files.list": 4 * 1024 * 1024,
  "cloudnet.files.read": ANSWER_MAX_BYTES,
  "cloudnet.backups.list": 1024 * 1024,
};

export function answerMaxBytes(type: OrderType): number {
  return LARGE_ANSWERS[type] ?? ANSWER_SMALL_MAX_BYTES;
}

/** Events a runner reports: its host's container events. */
export const EVENT_TYPES: readonly string[] = ["container"];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * How long the panel waits for the answer to an order: an image can take
 * many minutes to pull, a stop takes its own timeout and the wait for a
 * restarting container (local/containers.ts) on top.
 */
export function orderTimeoutMs(type: OrderType, args: unknown): number {
  const a = (args ?? {}) as { timeoutSeconds?: unknown; how?: { mode?: unknown; stopTimeoutSeconds?: unknown } };
  const seconds = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(value, 600) : 70;
  switch (type) {
    case "containers.deploy":
    case "containers.pullImage":
    // The new runner image is pulled before the answer.
    case "node.update":
      return 20 * MINUTE;
    case "containers.stop":
      return (seconds(a.timeoutSeconds) + 60) * 1000;
    case "containers.remove":
      return a.how?.mode === "force" ? 2 * MINUTE : (seconds(a.how?.stopTimeoutSeconds) + 60) * 1000;
    // The first apply may pull the router image; a restart recreates it.
    case "routing.apply":
    case "routing.restartRouter":
      return 10 * MINUTE;
    case "containers.start":
    case "serverDir.ensure":
      return 2 * MINUTE;
    case "serverDir.size":
      return 5 * MINUTE;
    case "files.tree":
    case "files.move":
      return 2 * MINUTE;
    case "files.remove":
    case "serverDir.remove":
      return 10 * MINUTE;
    case "files.upload":
    case "files.download":
    case "files.downloadZip":
    case "addons.upload":
    case "backups.send":
    case "backups.receive":
    case "transfer.sendServer":
    case "transfer.receiveServer":
    case "cloudnet.restUpload":
    case "cloudnet.restDownload":
      return TRANSFER_ORDER_TIMEOUT_MS;
    case "backups.runJob":
    case "backups.create":
    case "backups.restore":
      return BACKUP_JOB_ORDER_TIMEOUT_MS;
    case "backups.analyse":
      return 30 * MINUTE;
    case "backups.remove":
    case "backups.size":
    case "backups.running":
      return 2 * MINUTE;
    // A page waits for it, and the runner has it in memory.
    case "backups.progress":
      return 5_000;
    // Every byte of a server's folder, or of an archive, is read.
    case "transfer.listServer":
    case "transfer.listReceived":
    case "transfer.asideSize":
    case "transfer.checksumArchive":
      return 2 * HOUR;
    // A folder of a move is removed, file by file.
    case "transfer.withdrawPlaced":
    case "transfer.discardReceived":
    case "transfer.removeAside":
      return 30 * MINUTE;
    // A folder is renamed, or a small file written (or removed) in one step.
    case "transfer.markServer":
    case "transfer.unmarkServer":
    case "transfer.placeReceived":
    case "transfer.setAside":
    case "transfer.restoreAside":
      return 2 * MINUTE;
    // Each longer than the CloudNet runner's worst case for it, with a margin
    // (pinned in cloudnet-runner.test.ts):
    // - a relayed call ends within one deadline of 60 s, its token and a
    //   second try after a 401 included (cloudnet/rest.ts RELAY_CALL_MAX_MS);
    case "cloudnet.rest":
      return 75_000;
    // - a request to the root helper ends within 40 s, its wait for its turn
    //   included (cloudnet/helper-client.ts HELPER_ASK_MAX_MS);
    case "cloudnet.restart":
    case "cloudnet.ports":
    case "cloudnet.openPort":
    case "cloudnet.closePort":
      return 60_000;
    // - cloudnet.update downloads for 5 min at most (cloudnet/update.ts
    //   DOWNLOAD_MAX_MS) and waits 90 s for the helper
    //   (HELPER_UPDATE_ASK_MAX_MS);
    case "cloudnet.update":
      return 10 * MINUTE;
    // - the files of a service: the files helper ends each within 60 s, and a
    //   remove, which goes file by file, within 10 min (cloudnet/files/client.ts);
    case "cloudnet.files.list":
    case "cloudnet.files.read":
    case "cloudnet.files.write":
    case "cloudnet.files.mkdir":
    case "cloudnet.files.rename":
    case "cloudnet.files.links":
      return 90_000;
    case "cloudnet.files.remove":
      return 11 * MINUTE;
    case "cloudnet.files.upload":
    case "cloudnet.files.download":
    case "cloudnet.backups.download":
      return TRANSFER_ORDER_TIMEOUT_MS;
    case "cloudnet.backups.create":
    case "cloudnet.backups.restore":
      return BACKUP_JOB_ORDER_TIMEOUT_MS;
    case "cloudnet.backups.list":
    case "cloudnet.backups.remove":
    // - the cluster's orders wait 80 s for the helper, which may have dozens
    //   of firewall rules to write (HELPER_WIREGUARD_ASK_MAX_MS);
    case "cloudnet.cluster":
    case "cloudnet.wireguard":
    case "cloudnet.clusterConfig":
    case "cloudnet.stop":
      return 2 * MINUTE;
    // - cloudnet.hostMetrics reads the disk within 10 s
    //   (cloudnet/metrics.ts HOST_METRICS_MAX_MS): the default 30 s below.
    default:
      return ORDER_TIMEOUT_MS;
  }
}

export interface Order {
  /** Grows per node, also across panel restarts; a runner may see one twice after a reconnect. */
  id: number;
  type: string;
  args: unknown;
  nodeId: string;
  generation: number;
  issuedAt: number;
  /**
   * The session it is handed to: the nonce the runner opened that session
   * with. A runner carries out only orders of a session it holds.
   */
  session: string;
  /**
   * The panel takes what a refusal names besides its code and text (the
   * reason, limit and room of an Answer's error): a runner adds them only to
   * the answer of an order that says so. One of before does not look at it
   * and answers as ever; a panel of before, which takes no answer with a
   * field more, does not say it.
   */
  detail?: true;
}

/** An order as it travels: its exact bytes and the panel's signature over them. */
export interface OrderEnvelope {
  order: string;
  sig: string;
}

const encoder = new TextEncoder();

const PURPOSES = {
  enroll: "aethera-enroll-v1",
  enrolled: "aethera-enrolled-v1",
  challenge: "aethera-challenge-v1",
  session: "aethera-session-v1",
  order: "aethera-order-v1",
  address: "aethera-address-v1",
  // The panel's word that a node is revoked, for one challenge request (nonce): see RevokedAnswer.
  revoked: "aethera-revoked-v1",
} as const;

/**
 * The bytes a signature is made over: the purpose and the parts, one per
 * line. A signature for one purpose is never one for another.
 */
export function statement(purpose: keyof typeof PURPOSES, ...parts: (string | number)[]): Uint8Array {
  for (const part of parts) {
    if (typeof part === "string" && /[\r\n]/.test(part)) fail("A part of a statement holds a line break");
  }
  return encoder.encode([PURPOSES[purpose], ...parts.map(String)].join("\n"));
}

function signed(purpose: "order" | "address", json: string): Uint8Array {
  return statement(purpose, b64url(encoder.encode(json)));
}

export function signOrder(privateKey: string | KeyObject, order: Order): OrderEnvelope {
  const json = JSON.stringify(order);
  return { order: b64url(encoder.encode(json)), sig: signBytes(privateKey, signed("order", json)) };
}

/**
 * The order in an envelope, if `panelKey` signed it for `nodeId`. Throws
 * otherwise. Whether its type is one the runner carries out is the runner's
 * to say.
 */
export function openOrder(envelope: unknown, panelKey: string, nodeId: string): Order {
  const e = envelope as Partial<OrderEnvelope> | null;
  if (!e || typeof e !== "object" || typeof e.order !== "string" || typeof e.sig !== "string") {
    fail("Not an order");
  }
  if (e.order.length > ORDER_MAX_CHARS) fail("An order of excessive size");
  let json: string;
  try {
    json = fromB64url(e.order).toString("utf-8");
  } catch {
    fail("Not an order");
  }
  if (!verifyBytes(panelKey, signed("order", json), e.sig)) fail("The order's signature is not the panel's");

  let order: Order;
  try {
    order = JSON.parse(json) as Order;
  } catch {
    fail("Not an order");
  }
  if (
    !order ||
    typeof order !== "object" ||
    !Number.isSafeInteger(order.id) ||
    order.id < 1 ||
    typeof order.type !== "string" ||
    typeof order.nodeId !== "string" ||
    !Number.isSafeInteger(order.generation) ||
    !Number.isSafeInteger(order.issuedAt) ||
    typeof order.session !== "string" ||
    order.session.length > 128 ||
    (order.detail !== undefined && order.detail !== true)
  ) {
    fail("Not an order");
  }
  if (order.nodeId !== nodeId) fail("The order is for another node");
  return order;
}

// ---------------------------------------------------------------------------
// The panel's generation and address
// ---------------------------------------------------------------------------

/**
 * A runner keeps the highest generation it has seen and refuses a panel with
 * a lower one (design 6.9: what keeps two panels apart).
 */
export function acceptGeneration(highest: number, offered: unknown): { ok: boolean; highest: number } {
  if (typeof offered !== "number" || !Number.isSafeInteger(offered) || offered < 1) {
    return { ok: false, highest };
  }
  if (offered < highest) return { ok: false, highest };
  return { ok: true, highest: offered };
}

export interface Announcement {
  url: string;
  generation: number;
  issuedAt: number;
}

export interface SignedAnnouncement {
  announcement: string;
  sig: string;
}

/** True for an https address the runner may talk to: no user, no fragment. */
export function isPanelUrl(text: unknown): text is string {
  if (typeof text !== "string" || text.length > 2048) return false;
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search;
  } catch {
    return false;
  }
}

/**
 * The panel's address in its own Docker network. A runner on the panel's own
 * machine talks to it there; it is the only address without https a runner
 * takes, and only exactly this one. Enrollment and announcements stay https.
 */
export const INTERNAL_PANEL_URL = "http://aethera-app:3000";

/** An address a runner may talk to: an https one (isPanelUrl), or exactly INTERNAL_PANEL_URL. */
export function isRunnerPanelUrl(text: unknown): text is string {
  return isPanelUrl(text) || text === INTERNAL_PANEL_URL;
}

export function signAnnouncement(privateKey: string | KeyObject, announcement: Announcement): SignedAnnouncement {
  const json = JSON.stringify(announcement);
  return { announcement: b64url(encoder.encode(json)), sig: signBytes(privateKey, signed("address", json)) };
}

/**
 * A new panel address, if the pinned key signed it. The runner follows an
 * address only then (design 6.5); when it tries it is its own decision.
 */
export function openAnnouncement(signedAnnouncement: unknown, panelKey: string): Announcement {
  const s = signedAnnouncement as Partial<SignedAnnouncement> | null;
  if (!s || typeof s.announcement !== "string" || typeof s.sig !== "string" || s.announcement.length > 8192) {
    fail("Not an announcement");
  }
  let json: string;
  try {
    json = fromB64url(s.announcement).toString("utf-8");
  } catch {
    fail("Not an announcement");
  }
  if (!verifyBytes(panelKey, signed("address", json), s.sig)) {
    fail("The announcement's signature is not the panel's");
  }
  const a = JSON.parse(json) as Announcement;
  if (!a || !Number.isSafeInteger(a.generation) || a.generation < 1 || !Number.isSafeInteger(a.issuedAt)) {
    fail("Not an announcement");
  }
  if (!isPanelUrl(a.url)) fail("A panel address must be https");
  return { url: a.url, generation: a.generation, issuedAt: a.issuedAt };
}

// ---------------------------------------------------------------------------
// Checking what a runner sends
// ---------------------------------------------------------------------------

const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,40})?$/;
const NODE_ID = /^[a-f0-9]{24}$/;
const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const ERROR_CODE = /^[A-Z][A-Z_]{0,63}$/;

function bytesOf(value: unknown, length: number, what: string): string {
  try {
    if (typeof value === "string" && value.length <= 128 && fromB64url(value).length === length) return value;
  } catch {
    // refused below
  }
  fail(`Not ${what}`);
}

export function isVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION.test(value);
}

function version(value: unknown): string {
  if (!isVersion(value)) fail("Not a version");
  return value;
}

/** A machine's host name as the panel shows it. */
export function isHostname(value: unknown): value is string {
  return typeof value === "string" && HOSTNAME.test(value);
}

export function isNodeId(value: unknown): value is string {
  return typeof value === "string" && NODE_ID.test(value);
}

function nodeId(value: unknown): string {
  if (!isNodeId(value)) fail("Not a node id");
  return value;
}

export interface EnrollRequest {
  token: string;
  publicKey: string;
  /** The runner's signature over statement("enroll", sha256 of the token, its public key). */
  proof: string;
  runnerVersion: string;
  hostname?: string;
  /** What the runner is for; "servers" when it names none (every runner before PROTOCOL 5). */
  role: NodeRole;
  /** Sent only by a CloudNet runner whose install ran on the panel's own machine (--force-local). */
  local?: LocalClaim;
}

/**
 * "I am on the panel's own machine": a wish until the panel finds the proof
 * in its own Docker (rules/local-node.ts). With it the ports CloudNet has
 * there, and the most memory it may take.
 */
export interface LocalClaim extends LocalPorts {
  /** 32 random bytes: the proof's label is the hash of this and the install token. */
  nonce: string;
  memoryMaxMb: number;
  /** The node id of a servers runner on the same machine, whose servers' ports count too. */
  serversNode?: string;
}

/** More than any machine has: the claim's memory is shown, never used to give any out. */
const LOCAL_MEMORY_MOST_MB = 64 * 1024 * 1024;

export function parseLocalClaim(value: unknown): LocalClaim {
  const o = object(value, ["nonce", "proxyPort", "servicePorts", "memoryMaxMb"], ["serversNode"]);
  const range = list(o.servicePorts, 2, "ports of a range");
  if (range.length !== 2) fail("Not a range of ports");
  const [from, to] = range.map((one) => whole(one, 1, 65535, "a port"));
  const ports: LocalPorts = { proxyPort: whole(o.proxyPort, 1, 65535, "a port"), servicePorts: [from, to] };
  const problem = localPortsProblem(ports);
  if (problem) fail(problem);
  return {
    nonce: bytesOf(o.nonce, 32, "a nonce"),
    ...ports,
    memoryMaxMb: whole(o.memoryMaxMb, LOCAL_MEMORY_MIN_MB, LOCAL_MEMORY_MOST_MB, "a memory limit"),
    ...(o.serversNode !== undefined ? { serversNode: nodeId(o.serversNode) } : {}),
  };
}

export function isNodeRole(value: unknown): value is NodeRole {
  return (NODE_ROLES as readonly unknown[]).includes(value);
}

export function parseEnrollRequest(body: unknown): EnrollRequest {
  const o = object(body, ["token", "publicKey", "proof", "runnerVersion"], ["hostname", "role", "local"]);
  if (!isPublicKey(o.publicKey)) fail("Not a public key");
  if (o.hostname !== undefined && !isHostname(o.hostname)) {
    fail("Not a host name");
  }
  if (o.role !== undefined && !isNodeRole(o.role)) fail("Not a role");
  if (o.local !== undefined && o.role !== "cloudnet") fail("Only a CloudNet node can be on the panel's machine");
  return {
    role: (o.role as NodeRole | undefined) ?? "servers",
    token: bytesOf(o.token, 32, "a token"),
    publicKey: o.publicKey,
    proof: bytesOf(o.proof, 64, "a signature"),
    runnerVersion: version(o.runnerVersion),
    ...(o.hostname !== undefined ? { hostname: o.hostname as string } : {}),
    ...(o.local !== undefined ? { local: parseLocalClaim(o.local) } : {}),
  };
}

export interface ChallengeRequest {
  nodeId: string;
  /**
   * 32 random bytes of the runner's, new for every challenge. The panel signs
   * them with the challenge, and the session opened with it carries them.
   */
  nonce: string;
}

export function parseChallengeRequest(body: unknown): ChallengeRequest {
  const o = object(body, ["nodeId", "nonce"]);
  return { nodeId: nodeId(o.nodeId), nonce: bytesOf(o.nonce, 32, "a nonce") };
}

export interface SessionRequest {
  nodeId: string;
  /** The nonce the challenge was asked for with. */
  nonce: string;
  challenge: string;
  /** The runner's signature over statement("session", node id, nonce, challenge, generation). */
  signature: string;
  runnerVersion: string;
  /** What the runner speaks; PROTOCOL_UNNAMED when it names none (a runner from before). */
  protocol: number;
}

export function parseSessionRequest(body: unknown): SessionRequest {
  const o = object(body, ["nodeId", "nonce", "challenge", "signature", "runnerVersion"], ["protocol"]);
  return {
    nodeId: nodeId(o.nodeId),
    nonce: bytesOf(o.nonce, 32, "a nonce"),
    challenge: bytesOf(o.challenge, 48, "a challenge"),
    signature: bytesOf(o.signature, 64, "a signature"),
    runnerVersion: version(o.runnerVersion),
    protocol: o.protocol === undefined ? PROTOCOL_UNNAMED : protocolOf(o.protocol),
  };
}

function protocolOf(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 1000) fail("Not a protocol");
  return value as number;
}

/** A runner image as the runner says it runs: a reference pinned by digest. */
const RUNNER_IMAGE = /^[a-z0-9][a-z0-9._:/-]{0,255}@sha256:[a-f0-9]{64}$/;

export function isPinnedImage(value: unknown): value is string {
  return typeof value === "string" && value.length <= 400 && RUNNER_IMAGE.test(value);
}

export interface Answer {
  orderId: number;
  ok: boolean;
  result?: unknown;
  error?: AnswerError;
}

/** What came of an order that failed; besides the code and the text, only what the order asked for (Order.detail). */
export interface AnswerError extends HostErrorDetail {
  code: string;
  message: string;
}

/** The figures of a disk without room, for the panel's log. */
function parseRoom(value: unknown): RoomFigures {
  const r = object(value, ["unit", "needed", "free", "promised"]);
  if (r.unit !== "bytes" && r.unit !== "inodes") fail("Not a unit of room");
  return {
    unit: r.unit,
    needed: amount(r.needed, "an amount of room"),
    free: amount(r.free, "an amount of room"),
    promised: amount(r.promised, "an amount of room"),
  };
}

function parseAnswerError(value: unknown): AnswerError {
  const e = object(value, ["code", "message"], ["reason", "limit", "room"]);
  if (typeof e.code !== "string" || !ERROR_CODE.test(e.code)) fail("Not an error code");
  if (typeof e.message !== "string" || e.message.length > 500) fail("Not an error message");
  const error: AnswerError = { code: e.code, message: printable(e.message) };
  if (e.reason !== undefined) {
    if (typeof e.reason !== "string" || !ERROR_CODE.test(e.reason)) fail("Not a reason");
    error.reason = e.reason;
  }
  if (e.limit !== undefined) error.limit = whole(e.limit, 0, Number.MAX_SAFE_INTEGER, "a limit");
  if (e.room !== undefined) error.room = parseRoom(e.room);
  return error;
}

export function parseAnswer(body: unknown): Answer {
  const o = object(body, ["orderId", "ok"], ["result", "error"]);
  if (!Number.isSafeInteger(o.orderId) || (o.orderId as number) < 1) fail("Not an order id");
  if (typeof o.ok !== "boolean") fail("Not an answer");
  if (o.ok) {
    if (o.error !== undefined) fail("An answer is either a result or an error");
    return { orderId: o.orderId as number, ok: true, result: o.result };
  }
  if (o.result !== undefined) fail("An answer is either a result or an error");
  return { orderId: o.orderId as number, ok: false, error: parseAnswerError(o.error) };
}

/**
 * Text from a runner as it may reach a log or a page: line breaks and tabs
 * become spaces, every other control or format character a "?".
 */
export function printable(text: string): string {
  return text.replace(/[\t\n\r\v\f\u2028\u2029]/g, " ").replace(/[\p{C}]/gu, "?");
}

function space(value: unknown): { total: number; free: number } | null {
  if (value === null) return null;
  const o = object(value, ["total", "free"]);
  const total = amount(o.total, "a size");
  const free = amount(o.free, "a size");
  if (free > total) fail("More free than there is");
  return { total, free };
}

export function parseCapacity(value: unknown): HostCapacity {
  const o = object(value, ["memory", "cores", "disk"]);
  const memory = space(o.memory);
  if (!memory) fail("Not a memory size");
  if (!Number.isSafeInteger(o.cores) || (o.cores as number) < 1 || (o.cores as number) > 4096) {
    fail("Not a number of cores");
  }
  const disk = object(o.disk, ["data", "backup"]);
  return {
    memory,
    cores: o.cores as number,
    disk: { data: space(disk.data), backup: space(disk.backup) },
  };
}

/**
 * What a runner says of itself: its version, the protocol it speaks (none
 * from a runner before PROTOCOL 2) and the image its container runs, pinned
 * by digest (none when it cannot tell, such as outside a container).
 */
export interface RunnerVersion {
  version: string;
  /** None from a runner before PROTOCOL 2 (PROTOCOL_UNNAMED). */
  protocol?: number;
  image?: string;
  /** Its last update failed, and why (the helper went back to the runner before). */
  updateFailed?: UpdateFailed;
  /** A CloudNet runner: the CloudNet version its install pinned. */
  cloudnetVersion?: string;
}

/** What a failed update was to: a servers runner's image, or a CloudNet runner's version. */
export type UpdateFailed = { image: string; error: string } | { version: string; error: string };

function updateFailed(value: unknown): UpdateFailed {
  const f = object(value, ["error"], ["image", "version"]);
  if (typeof f.error !== "string" || f.error.length > 300) fail("Not an error");
  const error = printable(f.error);
  if (f.version !== undefined) {
    if (f.image !== undefined) fail("An update is to an image or to a version");
    return { version: version(f.version), error };
  }
  if (!isPinnedImage(f.image)) fail("Not a pinned image");
  return { image: f.image, error };
}

export function parseVersion(value: unknown): RunnerVersion {
  const o = object(value, ["version"], ["protocol", "image", "updateFailed", "cloudnetVersion"]);
  const said: RunnerVersion = { version: version(o.version) };
  if (o.protocol !== undefined) said.protocol = protocolOf(o.protocol);
  if (o.image !== undefined && o.image !== null) {
    if (!isPinnedImage(o.image)) fail("Not a pinned image");
    said.image = o.image;
  }
  if (o.updateFailed !== undefined) said.updateFailed = updateFailed(o.updateFailed);
  if (o.cloudnetVersion !== undefined) {
    if (!isCloudnetVersion(o.cloudnetVersion)) fail("Not a CloudNet version");
    said.cloudnetVersion = o.cloudnetVersion;
  }
  return said;
}

/** What a runner answers to `node.update`: nothing to do, or a helper started that replaces it. */
export function parseUpdateStarted(value: unknown): { state: "current" | "updating" } {
  const o = object(value, ["state"]);
  if (o.state !== "current" && o.state !== "updating") fail("Not an update state");
  return { state: o.state };
}

/** What an order of each type answers, checked. */
export const ORDER_RESULTS: Record<OrderType, (result: unknown) => unknown> = {
  "node.version": parseVersion,
  "node.capacity": parseCapacity,
  "node.uptime": parseUptime,
  "node.autonomy": nothing,
  "node.hardening": parseHardening,
  "containers.deploy": parseDeployed,
  "containers.inspect": parseInspection,
  "containers.givenEnv": parseGivenEnv,
  "containers.start": nothing,
  "containers.stop": nothing,
  "containers.remove": nothing,
  "containers.list": parseSummaries,
  "containers.listRunningServers": parseRunningServers,
  "containers.pullImage": nothing,
  "containers.sendLine": nothing,
  "containers.tailLogs": parseLogEntries,
  "containers.metrics": parseMetrics,
  "containers.followLogs": nothing,
  "containers.followMetrics": nothing,
  "stream.stop": nothing,
  "ports.check": parsePortCheck,
  // Where a folder a deleted server left went; a runner of before says nothing.
  "serverDir.ensure": (value) => (value == null ? { movedAside: null } : parsePlacedFolder(value)),
  "serverDir.size": parseSize,
  "textFiles.read": parseTextFileRead,
  "textFiles.write": parseTextFileWrite,
  "textFiles.create": nothing,
  "textFiles.find": parseFoundTextFiles,
  "files.tree": parseFileTree,
  "files.read": parseFileRead,
  "files.write": nothing,
  "files.remove": nothing,
  "files.move": nothing,
  "files.upload": nothing,
  "files.download": nothing,
  "files.downloadZip": nothing,
  "addons.list": parseAddonList,
  "addons.upload": parseAddonFile,
  "addons.remove": nothing,
  "addons.setEnabled": nothing,
  "serverDir.remove": nothing,
  "backups.create": parseBackupArchive,
  "backups.restore": nothing,
  "backups.remove": nothing,
  "backups.analyse": parseBackupContents,
  "backups.size": parseArchiveSize,
  "backups.running": parseRunningJobs,
  "backups.progress": (value) => parseRestoreProgress(value, printable),
  "backups.send": nothing,
  "backups.receive": parseBackupArchive,
  "backups.runJob": parseBackupJobResult,
  "node.announce": nothing,
  "node.update": parseUpdateStarted,
  "routing.apply": parseRoutingState,
  "routing.status": parseRoutingState,
  "routing.restartRouter": parseRoutingState,
  "firewall.status": parseFirewallState,
  "cloudnet.rest": parseRestAnswer,
  "cloudnet.restUpload": nothing,
  "cloudnet.restDownload": nothing,
  "cloudnet.hostMetrics": parseHostMetrics,
  "cloudnet.restart": parseRestartAnswer,
  "cloudnet.ports": parsePortList,
  "cloudnet.openPort": parsePortList,
  "cloudnet.closePort": parsePortList,
  "cloudnet.update": parseUpdatingAnswer,
  "cloudnet.files.list": parseFolderList,
  "cloudnet.files.read": parseTextRead,
  "cloudnet.files.write": parseTextWritten,
  "cloudnet.files.mkdir": nothing,
  "cloudnet.files.rename": nothing,
  "cloudnet.files.remove": nothing,
  "cloudnet.files.upload": nothing,
  "cloudnet.files.download": nothing,
  "cloudnet.files.links": parseLinksFound,
  "cloudnet.backups.create": parseBackupMade,
  "cloudnet.backups.list": parseBackupList,
  "cloudnet.backups.restore": parseBackupRestored,
  "cloudnet.backups.remove": nothing,
  "cloudnet.backups.download": nothing,
  "cloudnet.updateCloudnet": parseUpdatingAnswer,
  "cloudnet.updateState": parseCloudnetUpdateState,
  "cloudnet.cluster": parseClusterStatus,
  "cloudnet.wireguard": parseClusterStatus,
  "cloudnet.clusterConfig": parseClusterConfigAnswer,
  "cloudnet.stop": parseStoppingAnswer,
  "transfer.markServer": nothing,
  "transfer.unmarkServer": nothing,
  "transfer.listServer": parseFolderListing,
  "transfer.sendServer": nothing,
  "transfer.receiveServer": parseReceivedFolder,
  "transfer.listReceived": parseFolderListing,
  "transfer.placeReceived": parsePlacedFolder,
  "transfer.withdrawPlaced": nothing,
  "transfer.discardReceived": nothing,
  "transfer.setAside": nothing,
  "transfer.restoreAside": nothing,
  "transfer.asideSize": parseArchiveSize,
  "transfer.removeAside": nothing,
  "transfer.checksumArchive": parseChecksum,
};

// ---------------------------------------------------------------------------
// Events, and stream data
// ---------------------------------------------------------------------------

/** The container events the panel acts on (see the event listener). */
export const EVENT_ACTIONS: readonly string[] = ["kill", "oom", "die", "start", "stop", "destroy"];
/** Of an event's attributes, what reaches the panel besides the Aethera labels. */
const EVENT_ATTRIBUTES = /^(?:aethera\.[a-z0-9][a-z0-9._-]{0,119}|exitCode|name|image|signal)$/;

function event(value: unknown): HostContainerEvent | null {
  const o = object(value, ["action", "containerId", "attributes", "time"], ["timeNano"]);
  const action = text(o.action, 64, "an event");
  if (typeof o.containerId !== "string" || !/^[a-f0-9]{64}$/.test(o.containerId)) fail("Not a container id");
  if (!o.attributes || typeof o.attributes !== "object" || Array.isArray(o.attributes)) fail("Not attributes");
  const kept = Object.fromEntries(
    Object.entries(o.attributes as Record<string, unknown>).filter(([key]) => EVENT_ATTRIBUTES.test(key)),
  );
  const attributes = stringRecord(kept, { max: 64, name: EVENT_ATTRIBUTES, valueMax: 1024, what: "attributes" });
  const time = whole(o.time, 0, Number.MAX_SAFE_INTEGER, "a time");
  if (o.timeNano !== undefined && (typeof o.timeNano !== "number" || !Number.isFinite(o.timeNano) || o.timeNano < 0)) {
    fail("Not a time");
  }
  if (!EVENT_ACTIONS.includes(action)) return null;
  return {
    action,
    containerId: o.containerId,
    attributes,
    time,
    ...(o.timeNano !== undefined ? { timeNano: o.timeNano as number } : {}),
  };
}

/** A runner's report of its host's container events: each checked, those the panel does not act on left out. */
export function parseEventBatch(body: unknown): HostContainerEvent[] {
  const o = object(body, ["type", "events"]);
  if (typeof o.type !== "string" || !EVENT_TYPES.includes(o.type)) fail("Not an event a node reports");
  return list(o.events, EVENTS_MAX, "events")
    .map(event)
    .filter((e): e is HostContainerEvent => e !== null);
}

export const STREAM_ID = /^[A-Za-z0-9_-]{22}$/;

export function isStreamId(value: unknown): value is string {
  return typeof value === "string" && STREAM_ID.test(value);
}

export interface StreamItem {
  stream: string;
  lines?: LogLine[];
  metrics?: ContainerMetrics[];
  /** How far a backup job is, oldest first. */
  progress?: BackupProgress[];
  /** The stream is over, and why. */
  end?: string;
}

export interface StreamPush {
  items: StreamItem[];
  /** The streams the runner still has open. */
  alive: string[];
}

function streamId(value: unknown): string {
  if (!isStreamId(value)) fail("Not a stream id");
  return value;
}

/** What a runner pushes of the streams the panel opened. */
export function parseStreamPush(body: unknown): StreamPush {
  const o = object(body, ["items", "alive"]);
  const items = list(o.items, 1024, "stream items").map((one): StreamItem => {
    const i = object(one, ["stream"], ["lines", "metrics", "progress", "end"]);
    return {
      stream: streamId(i.stream),
      ...(i.lines !== undefined ? { lines: list(i.lines, 10_000, "log lines").map(parseLogLine) } : {}),
      ...(i.metrics !== undefined ? { metrics: list(i.metrics, 600, "samples").map(parseMetrics) } : {}),
      ...(i.progress !== undefined
        ? { progress: list(i.progress, 64, "progress lines").map((p) => parseBackupProgress(p, printable)) }
        : {}),
      ...(i.end !== undefined ? { end: text(i.end, 500, "a reason") } : {}),
    };
  });
  return { items, alive: list(o.alive, STREAMS_MAX, "streams").map(streamId) };
}

export { AETHERA_LABEL };

export function isOrderType(type: unknown): type is OrderType {
  return (ORDER_TYPES as readonly unknown[]).includes(type);
}
