/**
 * What a user may do in a CloudNet network (design 6.10, #57).
 *
 * A network permission comes from the user's role in that one network: its
 * owner, or a member's role. It is computed at request time and never stored
 * per user, and it never passes through the global permissions (roles,
 * `hasPermission`, wildcards such as `*` or `project.*`). So a global admin
 * who is not a member of a network has no permission in it.
 *
 * This file imports nothing, so client components may import it.
 */

/** The roles a member of a network can have. The owner is not a member. */
export const NETWORK_ROLES = Object.freeze(["admin", "manager", "viewer"] as const);
export type NetworkMemberRole = (typeof NETWORK_ROLES)[number];
/** A user's role in a network: its owner, or a member's role. */
export type NetworkRole = "owner" | NetworkMemberRole;

/** Every network permission, in the order of the design's table. */
export const NETWORK_PERMISSIONS = Object.freeze([
  "network.view",
  "network.services",
  "network.console",
  "network.files",
  "network.templates",
  "network.backups",
  "network.players",
  "network.node-console",
  "network.members",
  "network.settings",
] as const);
export type NetworkPermission = (typeof NETWORK_PERMISSIONS)[number];

/** What each member role may do (design 6.10). The owner may do everything. */
export const ROLE_NETWORK_PERMISSIONS: Readonly<Record<NetworkMemberRole, readonly NetworkPermission[]>> = Object.freeze({
  admin: NETWORK_PERMISSIONS,
  manager: Object.freeze([
    "network.view",
    "network.services",
    "network.console",
    "network.files",
    "network.templates",
    "network.backups",
    "network.players",
  ] as const),
  viewer: Object.freeze(["network.view"] as const),
});

function refuse(): never {
  throw new TypeError("A network role's permissions cannot be changed");
}

/** A set that cannot be changed: Object.freeze alone does not stop Set#add. */
function frozenSet(items: readonly NetworkPermission[]): ReadonlySet<NetworkPermission> {
  const set = new Set(items);
  Object.defineProperties(set, {
    add: { value: refuse },
    delete: { value: refuse },
    clear: { value: refuse },
  });
  return Object.freeze(set);
}

const BY_ROLE: Readonly<Record<NetworkRole, ReadonlySet<NetworkPermission>>> = Object.freeze({
  owner: frozenSet(NETWORK_PERMISSIONS),
  admin: frozenSet(ROLE_NETWORK_PERMISSIONS.admin),
  manager: frozenSet(ROLE_NETWORK_PERMISSIONS.manager),
  viewer: frozenSet(ROLE_NETWORK_PERMISSIONS.viewer),
});

const EMPTY: ReadonlySet<NetworkPermission> = frozenSet([]);

/** The permissions of a role in a network; none for anything that is not a role. */
export function networkPermissionsOf(role: NetworkRole): ReadonlySet<NetworkPermission> {
  return Object.hasOwn(BY_ROLE, role) ? BY_ROLE[role] : EMPTY;
}

export function isNetworkMemberRole(v: unknown): v is NetworkMemberRole {
  return typeof v === "string" && (NETWORK_ROLES as readonly string[]).includes(v);
}

export function isNetworkPermission(v: unknown): v is NetworkPermission {
  return typeof v === "string" && (NETWORK_PERMISSIONS as readonly string[]).includes(v);
}
