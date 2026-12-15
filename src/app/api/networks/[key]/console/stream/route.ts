import { HttpError } from "@/lib/api/errors";
import { sseResponse } from "@/lib/api/sse";
import { verifyAccessToken } from "@/lib/auth/jwt";
import { CONSOLE_RECHECK_MS, subscribeConsole } from "@/lib/networks/console-feed";
import { holdConsoleStream } from "@/lib/networks/console-streams";
import { assertConsoleAccess } from "@/lib/networks/console.service";
import { nodeOfNetwork } from "@/lib/networks/network-nodes";
import { withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/** What a timer can wait, at most. */
const TIMER_MAX_MS = 2 ** 31 - 1;

/** How long the login this request came with still lasts, in ms; 0 if that is not known. */
async function loginLeft(token: string | undefined): Promise<number> {
  const { exp } = (token && (await verifyAccessToken(token).catch(() => null))) || {};
  return exp === undefined ? 0 : Math.max(0, exp * 1000 - Date.now());
}

/**
 * GET /api/networks/<key>/console/stream?node=<id> — the live log of a node
 * of this network, for those with network.node-console there.
 *
 *   event: snapshot   { lines }        the last lines, sent first
 *   event: lines      { lines, gap }   what is new; `gap`: some were missed
 *   event: state      { reachable, code? }
 *   event: end        { reason }       "access": the user may not watch any
 *                                      more; "node": the node was removed or
 *                                      revoked; "replaced": the user opened
 *                                      too many (console-streams.ts). After
 *                                      these three the page stops; after any
 *                                      other ("login", "unchecked") it
 *                                      connects again
 *
 * The stream outlives the request's own checks. So it ends with the login it
 * was opened with: the page connects again, with the login the session has
 * by then or with none. And the user's right and the node's place in the
 * network are looked at again every CONSOLE_RECHECK_MS: a right that is gone
 * ends it, and so does one that cannot be looked at (the database is away),
 * as the page connects again and is checked anew.
 */
export const GET = withNetwork("network.node-console", async (req, { session, access }) => {
  const node = await nodeOfNetwork(access, req.nextUrl.searchParams.get("node") ?? "");
  // A pending or revoked node has no console, and will not have one by waiting.
  if (node.state !== "active") throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
  const left = await loginLeft(req.cookies.get("access_token")?.value);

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
        (now) => {
          if (now.state !== "active") return end("node");
          checking = false;
        },
        (err: unknown) => {
          if (err instanceof HttpError) return end(err.code === "NODE_NOT_FOUND" ? "node" : "access");
          console.warn("[networks] The right to an open console could not be looked at:", err);
          end("unchecked");
        },
      );
    }, CONSOLE_RECHECK_MS);
    channel.onClose(() => clearInterval(recheck));

    const login = setTimeout(() => end("login"), Math.min(left, TIMER_MAX_MS));
    channel.onClose(() => clearTimeout(login));

    channel.onClose(holdConsoleStream(session.userId, node.id, () => end("replaced")));

    channel.onClose(
      subscribeConsole(node.id, (event) => {
        const { type, ...data } = event;
        channel.send(type, data);
      }),
    );
  });
});
