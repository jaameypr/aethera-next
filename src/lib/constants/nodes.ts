/**
 * The log of nodes belongs to no project. Its entries carry this key, which
 * no project can have (a project key starts with a letter or digit).
 */
export const NODES_LOG_KEY = "_nodes";

/**
 * A network's log (#57): its entries carry "_network:" and the network's id
 * (not its key: a key freed and taken again must not inherit old entries).
 * No project key has "_" or ":", and the activity bell reads only project
 * keys, so a network's entries reach only the audit log.
 */
export const NETWORK_LOG_PREFIX = "_network:";

/** The log key of a network's entries. */
export function networkLogKey(networkId: string): string {
  return NETWORK_LOG_PREFIX + networkId;
}

/**
 * What takes a CloudNet node off its machine without the panel: its install
 * keeps the script there (CN_SCRIPT in lib/nodes/install-cloudnet-remove.ts).
 */
export const CLOUDNET_UNINSTALL_ON_NODE = "sudo sh /usr/local/lib/aethera/cloudnet-node.sh --role cloudnet --uninstall";

/** What updates CloudNet on its node without the panel (host/cloudnet/main.ts, update-cloudnet). */
export function cloudnetUpdateOnNode(version: string): string {
  return `sudo /usr/local/bin/aethera-runner update-cloudnet ${version}`;
}
