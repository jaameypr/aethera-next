import { jsonObject, notAnObject } from "@/lib/networks/route";
import { isServiceChange } from "@/lib/networks/service-changes";
import { changeNetworkService } from "@/lib/networks/service-control";
import { withService } from "@/lib/networks/service-route";

export const dynamic = "force-dynamic";

/**
 * POST /api/networks/<key>/services/<name>/lifecycle `{ action, run? }` —
 * changes one service of this network: "start", "stop" and "restart" by its
 * own command, or "force" for CloudNet to end it. `run` is the uniqueId the
 * page shows: the successor of a rotating one is not touched. Answers
 * `{ outcome, name }`; a stop goes on after that, and the service's `stopping`
 * says so until it has ended. Needs network.services. In the network's log.
 */
export const POST = withService("network.services", async (req, { session, access, name }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  if (!isServiceChange(body.action)) {
    return Response.json({ error: "action is start, stop, restart or force", code: "ACTION_INVALID" }, { status: 400 });
  }
  return Response.json(await changeNetworkService(access, session.userId, name, body.action, body.run));
});
