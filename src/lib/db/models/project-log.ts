import mongoose, { Schema, type Document, type Model } from "mongoose";

export const PROJECT_LOG_ACTIONS = [
  "SERVER_CREATED",
  "SERVER_DELETED",
  "SERVER_STARTED",
  "SERVER_STOPPED",
  "SERVER_VERSION_UPDATED",
  /** A node started a server that starts with the host, after it booted, without the panel. */
  "SERVER_STARTED_BY_NODE",
  /** A node stopped a server that kept crashing, without the panel. */
  "SERVER_HALTED_BY_NODE",
  /**
   * A node kept a server stopped that was stopped from inside it (a /stop in
   * the game) while the panel could not reach the node: Docker would have
   * started it again.
   */
  "SERVER_STOPPED_BY_NODE",
  /** A planned restart whose time passed during maintenance or while the panel was not running (`reason`). */
  "SERVER_RESTART_DROPPED",
  "BACKUP_CREATED",
  "BACKUP_RESTORED",
  "BACKUP_DELETED",
  "BACKUP_STARTED",
  "BACKUP_COMPLETED",
  "BACKUP_FAILED",
  "MEMBER_ADDED",
  "MEMBER_REMOVED",
  "MEMBER_ROLE_CHANGED",
  "SETTINGS_CHANGED",
  "PROJECT_CREATED",
  "PROJECT_UPDATED",
  "NODE_ADDED",
  "NODE_REVOKED",
  "NODE_CHANGED",
  "NODE_ENROLL_REFUSED",
  /** A node's runner was updated, by the panel or by hand on the node, or its update failed (`result`). */
  "NODE_UPDATED",
  /** An admin removed a node from the panel (its key revoked first). */
  "NODE_REMOVED",
  /** An admin prepared a move of the panel to another machine: maintenance began. */
  "PANEL_MOVE_PREPARED",
  /** An admin ended the panel's maintenance (a cancelled move, or after a restore). */
  "PANEL_MAINTENANCE_ENDED",
  /** A server moved to another host, or failed to, or went back (who, from, to, result). */
  "SERVER_MOVED",
  /** The copy a move left on a host was deleted after a user confirmed the move. */
  "SERVER_MOVE_SOURCE_DELETED",
  /** An admin marked a server's folder for its move again, so going back went on (who, server, host, move). */
  "SERVER_MOVE_MARKED_AGAIN",
  /** An admin stopped waiting for a host a move's cleanup waited for; what it would have done is left there (who, server, host, cleanup). */
  "SERVER_MOVE_WAIT_GIVEN_UP",
  /** Backups made on a move's target before it went back were copied back to the source (who, server, from, to, count). */
  "SERVER_MOVE_BACKUPS_BACK",
  /** A user kept the backups made on a move's target before it went back where they are (who, server, host, count). */
  "SERVER_MOVE_BACKUPS_KEPT",
  /** A user dismissed what moving a move's target backups back had left listed (who, server, host, count). */
  "SERVER_MOVE_BACKUPS_DISMISSED",
  /** A run of "empty this host" ended (in the nodes log). */
  "HOST_EMPTIED",
  /** An admin set or cleared the players' domain of the panel's own machine (in the nodes log). */
  "ROUTING_CHANGED",
  /** An admin restarted a host's router (who, host; `result: "failed"` and `error` when it failed). */
  "ROUTER_RESTARTED",
  /** An admin changed the route names per project and host, or the hold of a name given up (in the nodes log). */
  "ROUTE_LIMITS_CHANGED",
  "ROUTE_HOLD_RELEASED",
  /** A server was switched to a name, renamed, or switched back to its own port (`change`, `from`, `to`). */
  "SERVER_ROUTING_CHANGED",
  /** A user made a CloudNet network and became its owner (in the network's log: networkId, networkName, networkKey). */
  "NETWORK_CREATED",
  /** An admin opened a port on a CloudNet node (nodeId, nodeName, port, proto; `result: "unknown"` when the node did not say). */
  "NODE_PORT_OPENED",
  /** An admin closed a port on a CloudNet node (nodeId, nodeName, port, proto; `result: "unknown"` when the node did not say). */
  "NODE_PORT_CLOSED",
  /** An admin restarted CloudNet on a CloudNet node (nodeId, nodeName). */
  "CLOUDNET_RESTARTED",
  /** A network was renamed or described again (networkId, networkKey, networkName; `from`/`to` for the name, `description: true`). */
  "NETWORK_UPDATED",
  /** A member was added to a network (networkId, networkKey, networkName, member, memberId, role). */
  "NETWORK_MEMBER_ADDED",
  /** A network member's role changed (the same, with `from` and `to`). */
  "NETWORK_MEMBER_ROLE_CHANGED",
  /** A member was removed from a network (the same as added). */
  "NETWORK_MEMBER_REMOVED",
  /** A CloudNet node console command, with its full text (`command`) and `outcome`: requested, hint or refused (`reason`). */
  "NETWORK_CONSOLE_COMMAND",
  /** The hostname of a network on the panel's router was set, changed or taken away (networkId, networkKey, networkName, from, to, proxyProtocol). */
  "NETWORK_ROUTE_CHANGED",
  /** A player was kicked from a network (networkId, networkKey, networkName, playerId, playerName, `reason`, `outcome`: requested or refused with `reason`). */
  "NETWORK_PLAYER_KICKED",
  /** A player was sent to a server of a network (the same, with `server` and `task`). */
  "NETWORK_PLAYER_SENT",
  /**
   * A change to a template of a CloudNet network (nodeId, nodeName, `template` as storage/prefix/name; `result: "failed"`
   * with `error` when it failed, and part of it may have been made): the template made, or deleted with all it held, ...
   */
  "NETWORK_TEMPLATE_CREATED",
  "NETWORK_TEMPLATE_DELETED",
  /** ... a file written or uploaded (`path`, `size`), ... */
  "NETWORK_TEMPLATE_FILE_WRITTEN",
  /** ... a file deleted (`path`), or every file in a folder (`folder: true`, `count`), ... */
  "NETWORK_TEMPLATE_FILE_DELETED",
  /** ... a folder made (`path`), ... */
  "NETWORK_TEMPLATE_FOLDER_CREATED",
  /** ... a zip unpacked into it (`zip` its name, `count` files of `size` bytes, `paths` some of them, plugins first), ... */
  "NETWORK_TEMPLATE_UNPACKED",
  /** ... or it was sent to the other nodes of the cluster, over theirs (`nodes` their names, `away` those it did not reach). */
  "NETWORK_TEMPLATE_COPIED",
  /**
   * An update of the network's CloudNet (networkId, networkKey, networkName, from, to; `result`: started,
   * updated, failed with `node` and `error`, or `byHand: true` for one done on its node).
   */
  "NETWORK_CLOUDNET_UPDATED",
  /** A network was deleted by its owner (networkId, networkKey, networkName, members, nodes). */
  "NETWORK_DELETED",
  /**
   * A service of a network was started, stopped or restarted (networkId, networkKey, networkName, service, task, static,
   * nodeId, nodeName; `result`: "requested" until its end is known, "refused" or "unknown"; `created`: CloudNet made it again).
   */
  "NETWORK_SERVICE_STARTED",
  "NETWORK_SERVICE_STOPPED",
  "NETWORK_SERVICE_RESTARTED",
  /** A line for a service's console, with its full text (`command`) and `outcome`: requested or refused (`reason`). */
  "NETWORK_SERVICE_COMMAND",
  /**
   * A change to the files of a static service of a CloudNet network (service, nodeId, nodeName, `path`;
   * `result: "unknown"` when the node did not say whether it was done): a file saved or uploaded (`size`), ...
   */
  "NETWORK_FILE_WRITTEN",
  /** ... a file, or a folder with all that was in it, deleted, ... */
  "NETWORK_FILE_DELETED",
  /** ... moved or given another name (`to`), ... */
  "NETWORK_FILE_MOVED",
  /** ... or a folder made. */
  "NETWORK_FOLDER_CREATED",
  /** A backup of a static service (service, nodeId, nodeName, `backup`; `result`: failed or unknown) was started, ... */
  "NETWORK_BACKUP_CREATED",
  /** ... put back into its service, ... */
  "NETWORK_BACKUP_RESTORED",
  /** ... or deleted (`byRule: true`: by the network's rule for how many are kept, or how long). */
  "NETWORK_BACKUP_DELETED",
  /** How many backups a network keeps of each service, and how long (`keep`, `days`; null for no limit). */
  "NETWORK_BACKUP_RULE_CHANGED",
  /** An admin added a node to a network, and got its install command (networkId, networkName, nodeId, nodeName). */
  "NETWORK_NODE_ADDED",
  /** An admin set where the others reach a node's WireGuard (the same, `endpoint`: address and port, or null for where it calls from). */
  "NETWORK_NODE_ENDPOINT",
  /**
   * A change of a network's cluster (#63; the same, with `result`: requested,
   * failed (`error`, `nodes`, `reason`) or cancelled; none when it is done,
   * then `unreached` names nodes that were away). Connecting a node, giving
   * all of them the others' addresses again, removing one, and taking the
   * last one back to 127.0.0.1.
   */
  "NETWORK_NODE_CONNECTED",
  "NETWORK_CLUSTER_APPLIED",
  "NETWORK_NODE_REMOVED",
  "NETWORK_NODE_STANDALONE",
  /**
   * A node (nodeId, nodeName) has a revoked one (`revokedId`, `revokedName`)
   * of its network as a WireGuard peer no more; `result: "failed"` (`away`,
   * `reason`): it may still have. By who revoked that one.
   */
  "NETWORK_NODE_SHUT_OUT",
] as const;

export { NODES_LOG_KEY } from "@/lib/constants/nodes";

export type ProjectLogAction = (typeof PROJECT_LOG_ACTIONS)[number];

export interface IProjectLog extends Document {
  _id: mongoose.Types.ObjectId;
  projectKey: string;
  action: ProjectLogAction;
  actor: mongoose.Types.ObjectId;
  details: Record<string, unknown>;
  createdAt: Date;
}

const ProjectLogSchema = new Schema<IProjectLog>({
  projectKey: { type: String, required: true },
  action: { type: String, enum: PROJECT_LOG_ACTIONS, required: true },
  actor: { type: Schema.Types.ObjectId, ref: "User", required: true },
  details: { type: Schema.Types.Mixed, default: {} },
  createdAt: { type: Date, default: Date.now },
});

ProjectLogSchema.index({ projectKey: 1, createdAt: -1 });

export const ProjectLogModel: Model<IProjectLog> =
  mongoose.models.ProjectLog ||
  mongoose.model<IProjectLog>("ProjectLog", ProjectLogSchema);
