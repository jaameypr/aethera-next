import { runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { limitUnauthenticated, readJson } from "@/lib/nodes/limits";
import { enrollRunner } from "@/lib/nodes/node.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/enroll — a runner enrolls with its install token and
 * public key. No session: the token is what lets it in, once.
 */
export const POST = runnerRoute(async (req) => {
  limitUnauthenticated(req, "enroll");
  const body = await readJson(req, 4 * 1024);
  return runnerJson(await enrollRunner(body));
});
