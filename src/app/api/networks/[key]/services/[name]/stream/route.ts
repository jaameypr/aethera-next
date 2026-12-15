import { subscribeFeed } from "@/lib/networks/console-feed";
import { guardedStream } from "@/lib/networks/guarded-stream";
import { assertStillHolding } from "@/lib/networks/network-access";
import { findService, serviceReader } from "@/lib/networks/service-console";
import { withService } from "@/lib/networks/service-route";

export const dynamic = "force-dynamic";

/**
 * GET /api/networks/<key>/services/<name>/stream?run=<uniqueId> — the live
 * log of one service of this network, for those with network.console there.
 * `run` is the run of it the page shows: a rotating one that has a successor
 * by now is 404 SERVICE_GONE.
 *
 *   event: snapshot   { lines }        the last lines, sent first
 *   event: lines      { lines, gap }   what is new; `gap`: some were missed
 *   event: state      { reachable, code? }
 *   event: end        { reason }       "gone": this run of the service has
 *                                      ended for good; the others as in
 *                                      guarded-stream.ts. After "gone",
 *                                      "access" and "replaced" the page
 *                                      stops; after any other it connects
 *                                      again
 */
export const GET = withService("network.console", async (req, { session, access, name }) => {
  const found = await findService(access, name, req.nextUrl.searchParams.get("run") ?? undefined);
  const key = `service:${access.id}:${found.service.uniqueId}`;
  return guardedStream(req, {
    userId: session.userId,
    of: key,
    networkId: access.id,
    check: async () => {
      await assertStillHolding(access.id, session.userId, "network.console");
      return null;
    },
    start: (channel) =>
      channel.onClose(
        subscribeFeed(key, serviceReader(access.id, found), ({ type, ...data }) => {
          if (type === "state" && "code" in data && data.code === "SERVICE_GONE") {
            channel.send("end", { reason: "gone" });
            return channel.close();
          }
          channel.send(type, data);
        }),
      ),
  });
});
