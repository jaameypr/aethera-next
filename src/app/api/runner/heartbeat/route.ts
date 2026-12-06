import { authenticateRunner, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { readJson } from "@/lib/nodes/limits";

export const dynamic = "force-dynamic";

/** POST /api/runner/heartbeat — "still here". The session check notes it. */
export const POST = runnerRoute(async (req) => {
  await authenticateRunner(req);
  await readJson(req, 1024);
  return runnerJson({ ok: true });
});
