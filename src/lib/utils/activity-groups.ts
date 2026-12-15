import type { ProjectLogAction } from "@/lib/db/models/project-log";

/**
 * Action-type filter taxonomy for the audit log. Groups the 17 raw
 * `ProjectLogAction`s into the four categories an admin actually reasons about
 * (server / backup / members / project) so the filter UI can offer both a
 * one-click group toggle and per-action precision.
 */
export type ActionGroupKey = "server" | "backup" | "member" | "project" | "node" | "network" | "networkCluster";

export interface ActionGroup {
  key: ActionGroupKey;
  actions: ProjectLogAction[];
}

export const ACTION_GROUPS: ActionGroup[] = [
  {
    key: "server",
    actions: [
      "SERVER_CREATED",
      "SERVER_DELETED",
      "SERVER_STARTED",
      "SERVER_STOPPED",
      "SERVER_VERSION_UPDATED",
      "SERVER_STARTED_BY_NODE",
      "SERVER_HALTED_BY_NODE",
      "SERVER_STOPPED_BY_NODE",
      "SERVER_RESTART_DROPPED",
      "SERVER_MOVED",
      "SERVER_MOVE_SOURCE_DELETED",
      "SERVER_MOVE_MARKED_AGAIN",
      "SERVER_MOVE_WAIT_GIVEN_UP",
      "SERVER_MOVE_BACKUPS_BACK",
      "SERVER_MOVE_BACKUPS_KEPT",
      "SERVER_MOVE_BACKUPS_DISMISSED",
      "SERVER_ROUTING_CHANGED",
    ],
  },
  {
    key: "backup",
    actions: [
      "BACKUP_CREATED",
      "BACKUP_RESTORED",
      "BACKUP_DELETED",
      "BACKUP_STARTED",
      "BACKUP_COMPLETED",
      "BACKUP_FAILED",
    ],
  },
  {
    key: "member",
    actions: [
      "MEMBER_ADDED",
      "MEMBER_REMOVED",
      "MEMBER_ROLE_CHANGED",
      "NETWORK_MEMBER_ADDED",
      "NETWORK_MEMBER_ROLE_CHANGED",
      "NETWORK_MEMBER_REMOVED",
    ],
  },
  {
    key: "project",
    actions: ["SETTINGS_CHANGED", "PROJECT_CREATED", "PROJECT_UPDATED"],
  },
  {
    key: "node",
    actions: [
      "NODE_ADDED",
      "NODE_REVOKED",
      "NODE_CHANGED",
      "NODE_ENROLL_REFUSED",
      "NODE_UPDATED",
      "NODE_REMOVED",
      "HOST_EMPTIED",
      "ROUTING_CHANGED",
      "ROUTER_RESTARTED",
      "ROUTE_LIMITS_CHANGED",
      "ROUTE_HOLD_RELEASED",
      "PANEL_MOVE_PREPARED",
      "PANEL_MAINTENANCE_ENDED",
      "NODE_PORT_OPENED",
      "NODE_PORT_CLOSED",
      "CLOUDNET_RESTARTED",
    ],
  },
  {
    key: "network",
    actions: [
      "NETWORK_CREATED",
      "NETWORK_UPDATED",
      "NETWORK_CONSOLE_COMMAND",
      "NETWORK_ROUTE_CHANGED",
      "NETWORK_PLAYER_KICKED",
      "NETWORK_PLAYER_SENT",
      "NETWORK_TEMPLATE_CREATED",
      "NETWORK_TEMPLATE_DELETED",
      "NETWORK_TEMPLATE_FILE_WRITTEN",
      "NETWORK_TEMPLATE_FILE_DELETED",
      "NETWORK_TEMPLATE_FOLDER_CREATED",
      "NETWORK_TEMPLATE_UNPACKED",
      "NETWORK_TEMPLATE_COPIED",
      "NETWORK_CLOUDNET_UPDATED",
      "NETWORK_DELETED",
      "NETWORK_SERVICE_STARTED",
      "NETWORK_SERVICE_STOPPED",
      "NETWORK_SERVICE_RESTARTED",
      "NETWORK_SERVICE_COMMAND",
      "NETWORK_FILE_WRITTEN",
      "NETWORK_FILE_DELETED",
      "NETWORK_FILE_MOVED",
      "NETWORK_FOLDER_CREATED",
      "NETWORK_BACKUP_CREATED",
      "NETWORK_BACKUP_RESTORED",
      "NETWORK_BACKUP_DELETED",
      "NETWORK_BACKUP_RULE_CHANGED",
    ],
  },
  {
    key: "networkCluster",
    actions: [
      "NETWORK_NODE_ADDED",
      "NETWORK_NODE_CONNECTED",
      "NETWORK_NODE_ENDPOINT",
      "NETWORK_CLUSTER_APPLIED",
      "NETWORK_NODE_REMOVED",
      "NETWORK_NODE_STANDALONE",
      "NETWORK_NODE_SHUT_OUT",
    ],
  },
];

/** Every action across all groups, in display order. */
export const ALL_ACTIONS: ProjectLogAction[] = ACTION_GROUPS.flatMap(
  (g) => g.actions,
);
