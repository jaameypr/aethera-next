import { networkDeletion } from "@/lib/networks/delete-network";
import { withNetwork } from "@/lib/networks/route";
import { cloudnetUninstallCommand } from "@/lib/nodes/setup";

export const dynamic = "force-dynamic";

/** GET /api/networks/<key>/deletion — what stands in the way of deleting the network, what goes with it, and the uninstall commands. */
export const GET = withNetwork("network.settings", async (_req, { access }) => {
  return Response.json(
    {
      ...(await networkDeletion(access)),
      uninstall: { keep: cloudnetUninstallCommand(), purge: cloudnetUninstallCommand({ purge: true }) },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
});
