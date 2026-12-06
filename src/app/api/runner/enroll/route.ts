import { runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { limitUnauthenticated, readJson } from "@/lib/nodes/limits";
import { enrollRunner } from "@/lib/nodes/node.service";
import { maintenanceResponse } from "@/lib/services/maintenance";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/enroll — a runner enrolls with its install token and
 * public key. No session: the token is what lets it in, once.
 */
export const POST = runnerRoute(async (req) => {
  limitUnauthenticated(req, "enroll");
  // No new node while the panel is in maintenance; enrolled ones stay connected.
  const refused = maintenanceResponse();
  if (refused) return refused;
  const body = await readJson(req, 4 * 1024);
  return runnerJson(await enrollRunner(body));
});
