import { HttpError } from "@/lib/api/errors";
import { sseResponse } from "@/lib/api/sse";
import { CONSOLE_RECHECK_MS, subscribeConsole } from "@/lib/networks/console-feed";
import { assertConsoleAccess } from "@/lib/networks/console.service";
import { nodeOfNetwork } from "@/lib/networks/network-nodes";
import { withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/**
 * GET /api/networks/<key>/console/stream?node=<id> — the live log of a node
 * of this network, for those with network.node-console there.
 *
 *   event: snapshot   { lines }        the last lines, sent first
 *   event: lines      { lines, gap }   what is new; `gap`: some were missed
 *   event: state      { reachable, code? }
 *   event: end        { reason }       "access": the user may not watch any
 *                                      more; anything else: connect again
 *
 * The stream outlives the request's own check, so the user's right and the
 * node's place in the network are looked at again every CONSOLE_RECHECK_MS.
 * A right that is gone ends it, and so does one that cannot be looked at
 * (the database is away): the page connects again and is checked anew.
 */
export const GET = withNetwork("network.node-console", async (req, { session, access }) => {
  const node = await nodeOfNetwork(access, req.nextUrl.searchParams.get("node") ?? "");

  return sseResponse(req.signal, (channel) => {
    const end = (reason: string) => {
      channel.send("end", { reason });
      channel.close();
    };

    let checking = false;
    const recheck = setInterval(() => {
      // A check that hangs is as good as none: the stream ends at the next.
      if (checking) return end("unchecked");
      checking = true;
      assertConsoleAccess(access, session.userId, node.id).then(
        () => (checking = false),
        (err: unknown) => {
          if (err instanceof HttpError) return end("access");
          console.warn("[networks] The right to an open console could not be looked at:", err);
          end("unchecked");
        },
      );
    }, CONSOLE_RECHECK_MS);
    channel.onClose(() => clearInterval(recheck));

    channel.onClose(
      subscribeConsole(node.id, (event) => {
        const { type, ...data } = event;
        channel.send(type, data);
      }),
    );
  });
});
