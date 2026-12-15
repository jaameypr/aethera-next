import {
  Activity,
  ArrowRightLeft,
  Network,
  RotateCw,
  Play,
  Square,
  PlusCircle,
  Trash2,
  ArrowUpCircle,
  Database,
  DoorClosed,
  DoorOpen,
  DatabaseBackup,
  AlertTriangle,
  UserPlus,
  UserMinus,
  Users,
  Settings,
  FolderPlus,
  FolderCog,
  ServerCog,
  ServerOff,
  ShieldAlert,
  Truck,
  Wrench,
  type LucideIcon,
} from "lucide-react";

/** Icon + Tailwind text-color class for a project-log action. */
export interface ActivityVisual {
  Icon: LucideIcon;
  className: string;
}

const ACTIVITY_VISUALS: Record<string, ActivityVisual> = {
  SERVER_CREATED: { Icon: PlusCircle, className: "text-brand" },
  SERVER_DELETED: { Icon: Trash2, className: "text-destructive" },
  SERVER_STARTED: { Icon: Play, className: "text-brand" },
  SERVER_STOPPED: { Icon: Square, className: "text-muted-foreground" },
  SERVER_VERSION_UPDATED: { Icon: ArrowUpCircle, className: "text-info" },
  SERVER_STARTED_BY_NODE: { Icon: Play, className: "text-brand" },
  SERVER_HALTED_BY_NODE: { Icon: AlertTriangle, className: "text-destructive" },
  SERVER_STOPPED_BY_NODE: { Icon: Square, className: "text-muted-foreground" },
  SERVER_RESTART_DROPPED: { Icon: RotateCw, className: "text-warning" },
  SERVER_MOVED: { Icon: ArrowRightLeft, className: "text-info" },
  SERVER_MOVE_SOURCE_DELETED: { Icon: Trash2, className: "text-muted-foreground" },
  SERVER_MOVE_MARKED_AGAIN: { Icon: ArrowRightLeft, className: "text-warning" },
  SERVER_MOVE_WAIT_GIVEN_UP: { Icon: AlertTriangle, className: "text-warning" },
  SERVER_MOVE_BACKUPS_BACK: { Icon: Database, className: "text-info" },
  SERVER_MOVE_BACKUPS_KEPT: { Icon: Database, className: "text-muted-foreground" },
  SERVER_MOVE_BACKUPS_DISMISSED: { Icon: Database, className: "text-muted-foreground" },
  SERVER_ROUTING_CHANGED: { Icon: Network, className: "text-info" },
  BACKUP_CREATED: { Icon: Database, className: "text-info" },
  BACKUP_STARTED: { Icon: Database, className: "text-info" },
  BACKUP_COMPLETED: { Icon: Database, className: "text-info" },
  BACKUP_RESTORED: { Icon: DatabaseBackup, className: "text-info" },
  BACKUP_DELETED: { Icon: Trash2, className: "text-muted-foreground" },
  BACKUP_FAILED: { Icon: AlertTriangle, className: "text-destructive" },
  MEMBER_ADDED: { Icon: UserPlus, className: "text-brand" },
  MEMBER_REMOVED: { Icon: UserMinus, className: "text-destructive" },
  MEMBER_ROLE_CHANGED: { Icon: Users, className: "text-warning" },
  SETTINGS_CHANGED: { Icon: Settings, className: "text-warning" },
  PROJECT_CREATED: { Icon: FolderPlus, className: "text-brand" },
  PROJECT_UPDATED: { Icon: FolderCog, className: "text-warning" },
  NODE_ADDED: { Icon: ServerCog, className: "text-brand" },
  NODE_REVOKED: { Icon: ServerOff, className: "text-destructive" },
  NODE_CHANGED: { Icon: ServerCog, className: "text-warning" },
  NODE_ENROLL_REFUSED: { Icon: ShieldAlert, className: "text-destructive" },
  NODE_UPDATED: { Icon: ServerCog, className: "text-info" },
  NODE_REMOVED: { Icon: ServerOff, className: "text-muted-foreground" },
  PANEL_MOVE_PREPARED: { Icon: Truck, className: "text-warning" },
  PANEL_MAINTENANCE_ENDED: { Icon: Wrench, className: "text-brand" },
  HOST_EMPTIED: { Icon: ArrowRightLeft, className: "text-info" },
  ROUTING_CHANGED: { Icon: Network, className: "text-warning" },
  ROUTER_RESTARTED: { Icon: RotateCw, className: "text-warning" },
  NETWORK_CREATED: { Icon: Network, className: "text-brand" },
  NODE_PORT_OPENED: { Icon: DoorOpen, className: "text-warning" },
  NODE_PORT_CLOSED: { Icon: DoorClosed, className: "text-muted-foreground" },
  CLOUDNET_RESTARTED: { Icon: RotateCw, className: "text-warning" },
  ROUTE_LIMITS_CHANGED: { Icon: Network, className: "text-warning" },
  ROUTE_HOLD_RELEASED: { Icon: Network, className: "text-warning" },
};

const FALLBACK: ActivityVisual = { Icon: Activity, className: "text-muted-foreground" };

export function activityVisual(action: string): ActivityVisual {
  return ACTIVITY_VISUALS[action] ?? FALLBACK;
}
