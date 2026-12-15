import { applyCluster } from "@/lib/networks/cluster-connect";
import { dismissJob } from "@/lib/networks/cluster-job";
import { backToStandalone } from "@/lib/networks/cluster-remove";
import { clusterView } from "@/lib/networks/cluster-view";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import { checkPermission } from "@/lib/services/permission-check";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/networks/<key>/cluster — how the network's nodes are connected,
 * and the change of it under way. Addresses only for who manages nodes.
 */
export const GET = withNetwork("network.view", async (_req, { session, access }) => {
  const manage = await checkPermission(session.userId, "nodes.manage");
  return Response.json(await clusterView(access.id, { manage }), { headers: NO_STORE });
});

/**
 * POST /api/networks/<key>/cluster `{ action: "apply" }` gives every node of
 * the cluster the others' addresses once more. `{ action: "standalone",
 * restart: true }` takes the one node left of a cluster back to 127.0.0.1,
 * which restarts its CloudNet. Both are only started here (202).
 * `{ action: "dismiss", job }` puts what came of that change away, for
 * everyone; no node is asked anything, and what was done is in the log.
 */
export const POST = withNetwork(
  "network.view",
  async (req, { session, access }) => {
    const body = await jsonObject(req);
    if (!body) return notAnObject();
    if (body.action === "apply") await applyCluster(access.id, session.userId);
    else if (body.action === "standalone") {
      if (body.restart !== true) return unconfirmed();
      await backToStandalone(access.id, session.userId);
    } else if (body.action === "dismiss" && typeof body.job === "string") {
      await dismissJob(access.id, body.job);
      return Response.json({ ok: true }, { headers: NO_STORE });
    } else return Response.json({ error: 'action is "apply", "standalone" or "dismiss" with a job' }, { status: 400, headers: NO_STORE });
    return Response.json({ ok: true }, { status: 202, headers: NO_STORE });
  },
  { global: "nodes.manage" },
);

/** CloudNet stops and starts again, with every service on it: never without a word. */
function unconfirmed(): Response {
  return Response.json(
    { error: "This restarts CloudNet: confirm it with restart: true", code: "CLUSTER_RESTART_UNCONFIRMED" },
    { status: 400, headers: NO_STORE },
  );
}
