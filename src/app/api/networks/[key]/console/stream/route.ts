import { HttpError } from "@/lib/api/errors";
import { subscribeConsole } from "@/lib/networks/console-feed";
import { assertConsoleAccess } from "@/lib/networks/console.service";
import { guardedStream } from "@/lib/networks/guarded-stream";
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
 *   event: end        { reason }       "node": the node was removed or
 *                                      revoked; "access", "replaced",
 *                                      "login", "unchecked" as in
 *                                      guarded-stream.ts. After "node",
 *                                      "access" and "replaced" the page
 *                                      stops; after any other it connects
 *                                      again
 *
 * The user's right and the node's place in the network are looked at again
 * while it is open (guarded-stream.ts).
 */
export const GET = withNetwork("network.node-console", async (req, { session, access }) => {
  const node = await nodeOfNetwork(access, req.nextUrl.searchParams.get("node") ?? "");
  // A pending or revoked node has no console, and will not have one by waiting.
  if (node.state !== "active") throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");

  return guardedStream(req, {
    userId: session.userId,
    of: node.id,
    networkId: access.id,
    check: async () => {
      try {
        return (await assertConsoleAccess(access, session.userId, node.id)).state === "active" ? null : "node";
      } catch (err) {
        if (err instanceof HttpError && err.code === "NODE_NOT_FOUND") return "node";
        throw err;
      }
    },
    start: (channel) =>
      channel.onClose(
        subscribeConsole(node.id, (event) => {
          const { type, ...data } = event;
          channel.send(type, data);
        }),
      ),
  });
});
