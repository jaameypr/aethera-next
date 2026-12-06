import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { signBytes } from "@/host/protocol/keys";
import { parseChallengeRequest, statement } from "@/host/protocol/messages";
import { activeNodeIds, renewingNode, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { peekPanelIdentity } from "@/lib/nodes/identity";
import {
  GatewayError,
  limitOpeningAddress,
  limitOpeningNode,
  noteFailedOpening,
  openingUnderPressure,
  readJson,
} from "@/lib/nodes/limits";
import { issueChallenge } from "@/lib/nodes/sessions";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/session/challenge — the first half of opening a session:
 * a challenge for an enrolled node, with the panel's generation, both signed
 * by the panel so the runner can hold them against the key it pinned.
 *
 * A runner renews with the session it holds (counted as its node); without
 * one, the call is limited per address and per node, and while failed
 * attempts flood the route, an unknown node is refused without a lookup.
 */
export const POST = runnerRoute(async (req) => {
  const renewing = renewingNode(req);
  if (!renewing) limitOpeningAddress(req);
  const { nodeId } = parseChallengeRequest(await readJson(req, 1024));
  if (renewing && renewing !== nodeId) throw new GatewayError(401, "Refused");
  const refused = () => {
    if (!renewing) noteFailedOpening();
    return new GatewayError(403, "Refused");
  };

  if (!renewing && openingUnderPressure() && !(await activeNodeIds()).has(nodeId)) throw refused();
  await connectDB();
  const node = await NodeModel.findById(nodeId).select("state").lean();
  const panel = await peekPanelIdentity();
  if (!node || node.state !== "active" || !panel) throw refused();
  if (!renewing) limitOpeningNode(nodeId);

  const challenge = issueChallenge(nodeId, panel.generation);
  if (!challenge) throw new GatewayError(503, "Busy");
  return runnerJson({
    challenge,
    generation: panel.generation,
    signature: signBytes(panel.privateKey, statement("challenge", nodeId, challenge, panel.generation)),
  });
});
