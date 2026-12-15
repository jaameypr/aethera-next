import { HttpError } from "@/lib/api/errors";
import { cloudnetUpdateRuns } from "@/lib/networks/cloudnet-update";
import { nodeOfNetwork } from "@/lib/networks/network-nodes";
import { withNetwork } from "@/lib/networks/route";
import { startRunnerUpdate } from "@/lib/nodes/node-update.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/networks/<key>/nodes/<nodeId>/update — updates the node's runner
 * to the panel's. Only a node of this network: any other id is 404. Not
 * while CloudNet is updated there: that is carried out by the runner's program.
 */
export const POST = withNetwork<{ key: string; nodeId: string }>(
  "network.view",
  async (_req, { session, params, access }) => {
    const node = await nodeOfNetwork(access, params.nodeId);
    if (await cloudnetUpdateRuns(access.id)) {
      throw new HttpError(409, "An update of this network's CloudNet is under way", "CLOUDNET_UPDATE_RUNNING");
    }
    return Response.json(await startRunnerUpdate(node.id, session.userId), { status: 202, headers: { "Cache-Control": "no-store" } });
  },
  { global: "nodes.manage" },
);
