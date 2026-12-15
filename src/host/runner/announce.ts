import { HostError } from "../errors";
import { keepAnnouncement } from "./address";
import type { StateStore } from "./state";

/**
 * The order `node.announce`, for a runner of either role: the panel
 * announces an address, signed with its pinned key. The runner keeps it as
 * another address (address.ts) and does not switch there: it switches only
 * when the address it talks to stops answering. An announcement it does
 * not take is refused (REFUSED).
 */
export async function takeAnnouncement(store: StateStore, signed: unknown, log?: (line: string) => void): Promise<void> {
  let kept: ReturnType<typeof keepAnnouncement>;
  try {
    kept = keepAnnouncement(store.state, signed);
  } catch (err) {
    throw new HostError("REFUSED", err instanceof Error ? err.message : String(err));
  }
  // Nothing is awaited between the check and the change: it is made to
  // the state it was checked against.
  await store.update(() => kept.state);
  const { url, generation } = kept.announcement;
  const { panelUrl } = kept.state;
  log?.(
    url === panelUrl
      ? `The panel announced the address this runner talks to, ${url} (generation ${generation}).`
      : `The panel announced another address, ${url} (generation ${generation}): kept, to try when ${panelUrl} stops answering.`,
  );
}
