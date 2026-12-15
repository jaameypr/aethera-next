/**
 * A server of a node that went to "error": off its node's list of what it
 * starts at a boot now (alone.leaveNodeList), not at the next list sync up to
 * a minute later (#121).
 *
 * Never waited for. Whoever stored the error may hold the server's lifecycle
 * op or a container's event queue, or still owe a user the stop's own error:
 * a node that is slow to answer holds none of them, and nothing here can take
 * that error's place. The list is read from the database when it is sent, so
 * a send after the hold is let go is right: a start in between keeps the
 * server on it, as it should.
 *
 * No module is loaded here before it is needed: who stores an error does not
 * load what sends a node its list.
 */

const pending = new Set<Promise<void>>();

export function leaveNodeListSoon(server: { host?: string | null }): void {
  const sending = Promise.resolve()
    .then(() => import("@/lib/nodes/alone"))
    .then(({ leaveNodeList }) => leaveNodeList(server))
    .catch((err) => console.warn(`[nodes] Sending node ${server.host} its list failed:`, err));
  pending.add(sending);
  void sending.finally(() => pending.delete(sending));
}

/** For tests: once every list asked for so far is sent (or failed). */
export async function nodeListsSent(): Promise<void> {
  while (pending.size) await Promise.all([...pending]);
}
