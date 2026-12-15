import type { TFunction } from "@/lib/i18n/index";

/**
 * The text for a failed answer of a network route (#57): a code the panel
 * answers with has its own text in the user's language. An answer without a
 * known code gets `fallback`, a generic text of the caller: the API's own
 * text is English, and a raw code is never shown.
 */
const CODE_KEYS: Readonly<Record<string, string>> = {
  // The network
  NETWORK_KEY_TAKEN: "networks.errors.networkKeyTaken",
  NETWORK_CHANGED: "networks.errors.networkChanged",
  NETWORK_NOT_FOUND: "networks.errors.networkNotFound",
  NETWORK_FORBIDDEN: "networks.errors.networkForbidden",
  FORBIDDEN: "networks.errors.forbidden",
  BAD_KEY: "networks.errors.badKey",
  BAD_NAME: "networks.errors.badName",
  BAD_DESCRIPTION: "networks.errors.badDescription",
  NOTHING_TO_CHANGE: "networks.errors.nothingToChange",
  MAINTENANCE: "networks.errors.maintenance",
  ACTION_LIMIT: "networks.errors.actionLimit",
  // Nodes
  NETWORK_FULL: "networks.errors.networkFull",
  WAITING_OTHER_NETWORK: "networks.errors.waitingOtherNetwork",
  NODE_ENROLLED: "networks.errors.nodeEnrolled",
  NODE_BEING_ADDED: "networks.errors.nodeBeingAdded",
  WAITING_OTHER_ROLE: "networks.errors.waitingOtherRole",
  NODE_NOT_FOUND: "networks.errors.nodeNotFound",
  // Updates and removal
  CLOUDNET_VERSION_UNSUPPORTED: "networkUpdates.errors.versionUnsupported",
  CLOUDNET_UPDATE_RUNNING: "networkUpdates.errors.updateRunning",
  NETWORK_CLOUDNET_OTHER: "networkUpdates.errors.networkCloudnetOther",
  NO_ACTIVE_NODE: "networkUpdates.errors.noActiveNode",
  CLOUDNET_CURRENT: "networkUpdates.errors.cloudnetCurrent",
  CLOUDNET_NEWER: "networkUpdates.errors.cloudnetNewer",
  NODE_UNREACHABLE: "networkUpdates.errors.nodeUnreachable",
  RUNNER_OUTDATED: "networkUpdates.errors.runnerOutdated",
  RUNNER_UPDATE_RUNNING: "networkUpdates.errors.runnerUpdateRunning",
  UPDATE_RUNNING: "networkUpdates.errors.runnerUpdateRunning",
  UPDATE_BY_HAND: "networkUpdates.errors.updateByHand",
  RUNNER_TOO_NEW: "networkUpdates.errors.runnerTooNew",
  RUNNER_CURRENT: "networkUpdates.errors.runnerCurrent",
  NO_CLOUDNET_RUNNER: "networks.install.setup.noCloudnetRunner",
  NO_PANEL_URL: "networks.install.setup.missing",
  NETWORK_OWNER_ONLY: "networkUpdates.errors.ownerOnly",
  NETWORK_HAS_NODES: "networkUpdates.errors.networkHasNodes",
  CONFIRM_NAME: "networkUpdates.errors.confirmName",
  // The cluster of a network's nodes (#63)
  NODE_IN_CLUSTER: "networkCluster.errors.nodeInCluster",
  CLUSTER_BUSY: "networkCluster.errors.busy",
  CLUSTER_RESTART_UNCONFIRMED: "networkCluster.errors.restartUnconfirmed",
  CLUSTER_IS_FIRST: "networkCluster.errors.isFirst",
  CLUSTER_LOCAL_NODE: "networkCluster.errors.localNode",
  CLUSTER_NODE_OFFLINE: "networkCluster.errors.nodeOffline",
  CLUSTER_NO_ENDPOINT: "networkCluster.errors.noEndpoint",
  CLUSTER_BAD_ENDPOINT: "networkCluster.errors.badEndpoint",
  CLUSTER_SAME_ENDPOINT: "networkCluster.errors.sameEndpoint",
  CLUSTER_SAME_KEY: "networkCluster.errors.sameKey",
  CLUSTER_NO_RANGE: "networkCluster.errors.noRange",
  CLUSTER_RANGE_USED: "networkCluster.errors.rangeUsed",
  CLUSTER_NO_HANDSHAKE: "networkCluster.errors.noHandshake",
  CLUSTER_FIRST_NOT_BACK: "networkCluster.errors.firstNotBack",
  CLUSTER_NOT_BACK: "networkCluster.errors.notBack",
  CLUSTER_NOT_REGISTERED: "networkCluster.errors.notRegistered",
  CLUSTER_NOT_WHOLE: "networkCluster.errors.notWhole",
  CLUSTER_NODE_FAILED: "networkCluster.errors.nodeFailed",
  CLUSTER_BACKUP_RUNS: "networkCluster.errors.backupRuns",
  CLUSTER_NOT_ALONE: "networkCluster.errors.notAlone",
  CLUSTER_NOT_IN_ONE: "networkCluster.errors.notInOne",
  CLUSTER_NOT_REMOVING: "networkCluster.errors.notRemoving",
  CLUSTER_INTERRUPTED: "networkCluster.errors.interrupted",
  CLUSTER_RIGHT_LOST: "networkCluster.errors.rightLost",
  // Members
  MEMBER_CHANGED: "networks.members.errors.memberChanged",
  ALREADY_MEMBER: "networks.members.errors.alreadyMember",
  IS_OWNER: "networks.members.errors.isOwner",
  NOT_MEMBER: "networks.members.errors.notMember",
  USER_NOT_FOUND: "networks.members.errors.userNotFound",
  BAD_USER: "networks.members.errors.badUser",
  BAD_ROLE: "networks.members.errors.badRole",
  // Players
  PLAYER_NOT_FOUND: "networkPlayers.errors.playerNotFound",
  NO_BRIDGE: "networkPlayers.errors.noBridge",
  BAD_REASON: "networkPlayers.errors.badReason",
  BAD_PLAYER: "networkPlayers.errors.badPlayer",
  BAD_TARGET: "networkPlayers.errors.badTarget",
  TARGET_NOT_FOUND: "networkPlayers.errors.targetNotFound",
  TARGET_UNAVAILABLE: "networkPlayers.errors.targetUnavailable",
  NODE_OFFLINE: "networkPlayers.errors.nodeOffline",
  RUNNER_TOO_OLD: "networkPlayers.errors.runnerTooOld",
};

/** Why the panel cannot add a CloudNet node now (its setup), each with its own text. */
const SETUP_KEYS: Readonly<Record<string, string>> = {
  missing: "networks.install.setup.missing",
  "not-https": "networks.install.setup.notHttps",
  "no-cloudnet-runner": "networks.install.setup.noCloudnetRunner",
};

/** Why a network's live state (or a part of it) cannot be read: NetworkState's `problem`. */
const STATE_KEYS: Readonly<Record<string, string>> = {
  NO_NODE: "networkState.errors.noNode",
  HOST_UNREACHABLE: "networkState.errors.hostUnreachable",
  CLOUDNET_UNREACHABLE: "networkState.errors.cloudnetUnreachable",
  CLOUDNET_ANSWER: "networkState.errors.cloudnetAnswer",
  REST_AUTH_FAILED: "networkState.errors.restAuthFailed",
  RUNNER_TOO_OLD: "networkState.errors.runnerTooOld",
  TOO_LARGE: "networkState.errors.tooLarge",
  TIMEOUT: "networkState.errors.timeout",
  FAILED: "networkState.errors.failed",
};

export interface FailedBody {
  error?: unknown;
  code?: unknown;
  reason?: unknown;
}

/** The codes a text is written for. */
export const KNOWN_NETWORK_CODES: readonly string[] = [...new Set([...Object.keys(CODE_KEYS), ...Object.keys(STATE_KEYS)])];

export function networkErrorText(body: FailedBody | null | undefined, t: TFunction, fallback: string): string {
  const code = body?.code;
  if (typeof code === "string" && Object.hasOwn(CODE_KEYS, code)) return t(CODE_KEYS[code]);
  if (typeof code === "string" && Object.hasOwn(STATE_KEYS, code)) return t(STATE_KEYS[code]);
  const reason = body?.reason;
  if (typeof reason === "string" && Object.hasOwn(SETUP_KEYS, reason)) return t(SETUP_KEYS[reason]);
  return fallback;
}
