import { guardedStream } from "@/lib/networks/guarded-stream";
import { assertStillHolding } from "@/lib/networks/network-access";
import { watchNetworkState } from "@/lib/networks/network-state";
import { stateFor } from "@/lib/networks/network-state-view";
import { withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/**
 * GET /api/networks/<key>/state/stream — the network's live state, for its
 * members: each message is the whole of it, as this member may see it; the
 * last known one at once, if there is one, and then each that is read. Why
 * it ends ("access", "replaced", "login", "unchecked"): guarded-stream.ts.
 */
export const GET = withNetwork("network.view", (req, { session, access }) => {
  // As the last look at it said: a role that changes shows in the next state.
  let now = access;
  return guardedStream(req, {
    userId: session.userId,
    of: `state:${access.id}`,
    networkId: access.id,
    check: async () => {
      now = await assertStillHolding(access.id, session.userId, "network.view");
      return null;
    },
    start: (channel) =>
      channel.onClose(watchNetworkState(access.id, (state) => channel.send(null, stateFor(now, state)))),
  });
});
