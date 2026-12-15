import type { NetworkPermission } from "./permissions";

/**
 * The tabs of a network's page (#57): one registry, so a later issue turns
 * its tab on by flipping `ready` and nothing else. A tab that is not ready
 * is hidden for everyone, and so is one the user's role does not allow. The
 * tab's page checks its permission on its own: this list only decides what
 * is offered.
 *
 * This file imports only a type, so client components may import it.
 */
export type NetworkTabId =
  | "overview"
  | "services"
  | "console"
  | "templates"
  | "players"
  | "backups"
  | "nodes"
  | "members"
  | "settings";

export interface NetworkTab {
  id: NetworkTabId;
  /** The network permission its page needs. */
  permission: NetworkPermission;
  /** Built yet: a tab that is not hidden. */
  ready: boolean;
}

/** In the order they are shown. */
export const NETWORK_TABS: readonly NetworkTab[] = Object.freeze([
  { id: "overview", permission: "network.view", ready: true },
  { id: "services", permission: "network.view", ready: false },
  { id: "console", permission: "network.node-console", ready: true },
  { id: "templates", permission: "network.templates", ready: false },
  { id: "players", permission: "network.view", ready: false },
  { id: "backups", permission: "network.backups", ready: false },
  { id: "nodes", permission: "network.view", ready: true },
  { id: "members", permission: "network.view", ready: true },
  { id: "settings", permission: "network.settings", ready: true },
]);

/** The tabs that are built and that these permissions allow, in order. */
export function visibleTabs(permissions: ReadonlySet<NetworkPermission>): NetworkTabId[] {
  return NETWORK_TABS.filter((tab) => tab.ready && permissions.has(tab.permission)).map((tab) => tab.id);
}

/** The overview is the network's own page, the others lie under it. */
export function networkTabHref(key: string, id: NetworkTabId): string {
  return id === "overview" ? `/networks/${key}` : `/networks/${key}/${id}`;
}
