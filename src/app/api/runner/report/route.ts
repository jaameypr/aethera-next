import { parseReport } from "@/host/protocol/reports";
import { authenticateRunner, runnerJson, runnerRoute, serversOnly } from "@/lib/nodes/gateway";
import { readJson } from "@/lib/nodes/limits";
import { takeReport } from "@/lib/nodes/alone";
import { compareNode } from "@/lib/docker/event-listener";
import { startServersAfterNodeBoot } from "@/lib/docker/boot-start";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/report — what the runner did on its own while it could
 * not reach the panel: servers it started after the node booted, servers it
 * stopped for crashing, servers stopped from inside that it kept stopped.
 * Each item is checked; only servers of this node are touched. Answers the
 * ids it took, which the runner then forgets.
 */
export const POST = runnerRoute(async (req) => {
  const { nodeId, session } = serversOnly(await authenticateRunner(req));
  const items = parseReport(await readJson(req, 256 * 1024));
  const taken = await takeReport(
    nodeId,
    items,
    {
      compare: compareNode,
      bootStart: async (id) => {
        // Starting takes a while: the runner need not wait for it.
        void startServersAfterNodeBoot(id).catch((err) => console.warn("[nodes] Starting a node's servers failed:", err));
      },
    },
    session.id,
  );
  return runnerJson({ taken });
});
