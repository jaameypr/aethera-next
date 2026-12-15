import type { NetworkPermission } from "./permissions";
import { serviceHref } from "./service-names";

/**
 * The tabs of a service's page (#59), as tabs.ts has those of a network: a
 * later issue turns its tab on by flipping `ready`, and adds its page under
 * /networks/[key]/services/[name]/<id>. A tab that is not ready is hidden
 * for everyone, so is one the user's role does not allow, and so are the
 * tabs of a static service's files for a rotating one, which keeps none.
 * The tab's page checks its permission on its own.
 *
 * Client components may import this file.
 */
export type ServiceTabId = "console" | "logs" | "files" | "backups";

export interface ServiceTab {
  id: ServiceTabId;
  /** The network permission its page needs. */
  permission: NetworkPermission;
  /** Built yet: a tab that is not hidden. */
  ready: boolean;
  /** Only for a static service: it is about the files it keeps. */
  staticOnly: boolean;
}

/** In the order they are shown. */
export const SERVICE_TABS: readonly ServiceTab[] = Object.freeze([
  { id: "console", permission: "network.console", ready: false, staticOnly: false },
  { id: "logs", permission: "network.console", ready: false, staticOnly: false },
  { id: "files", permission: "network.files", ready: false, staticOnly: true },
  { id: "backups", permission: "network.backups", ready: false, staticOnly: true },
]);

/** The tabs that are built, that these permissions allow, and that a service of this kind has, in order. */
export function visibleServiceTabs(permissions: Iterable<NetworkPermission>, isStatic: boolean): ServiceTabId[] {
  const held = new Set(permissions);
  return SERVICE_TABS.filter((tab) => tab.ready && held.has(tab.permission) && (isStatic || !tab.staticOnly)).map((tab) => tab.id);
}

export function serviceTabHref(networkKey: string, name: string, id: ServiceTabId): string {
  return `${serviceHref(networkKey, name)}/${id}`;
}
