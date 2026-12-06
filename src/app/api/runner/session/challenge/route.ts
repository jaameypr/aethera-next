import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { signBytes } from "@/host/protocol/keys";
import { parseChallengeRequest, statement } from "@/host/protocol/messages";
import { runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { peekPanelIdentity } from "@/lib/nodes/identity";
import { GatewayError, limitUnauthenticated, readJson } from "@/lib/nodes/limits";
import { issueChallenge } from "@/lib/nodes/sessions";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/session/challenge — the first half of opening a session:
 * a challenge for an enrolled node, with the panel's generation, both signed
 * by the panel so the runner can hold them against the key it pinned.
 */
export const POST = runnerRoute(async (req) => {
  limitUnauthenticated(req, "session");
  const { nodeId } = parseChallengeRequest(await readJson(req, 1024));

  await connectDB();
  const node = await NodeModel.findById(nodeId).select("state").lean();
  const panel = await peekPanelIdentity();
  if (!node || node.state !== "active" || !panel) throw new GatewayError(403, "Refused");

  const challenge = issueChallenge(nodeId, panel.generation);
  if (!challenge) throw new GatewayError(503, "Busy");
  return runnerJson({
    challenge,
    generation: panel.generation,
    signature: signBytes(panel.privateKey, statement("challenge", nodeId, challenge, panel.generation)),
  });
});
