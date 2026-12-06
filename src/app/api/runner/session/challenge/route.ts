import { signBytes } from "@/host/protocol/keys";
import { parseChallengeRequest, statement } from "@/host/protocol/messages";
import { activeNodeKey, renewingNode, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { peekPanelIdentity } from "@/lib/nodes/identity";
import { GatewayError, limitOpeningAddress, noteFailedOpening, readJson } from "@/lib/nodes/limits";
import { issueChallenge } from "@/lib/nodes/sessions";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/session/challenge — the first half of opening a session:
 * a challenge for an enrolled node, with the panel's generation, both signed
 * by the panel so the runner can hold them against the key it pinned.
 *
 * A runner renews with the session it holds (counted as its node). Without
 * one the call is limited per address; while failed attempts flood the
 * route, nodes are looked up in a list read at most once a minute. Nothing
 * is kept for a challenge until it is used.
 */
export const POST = runnerRoute(async (req) => {
  const renewing = renewingNode(req);
  if (!renewing) limitOpeningAddress(req);
  const { nodeId } = parseChallengeRequest(await readJson(req, 1024));
  if (renewing && renewing !== nodeId) throw new GatewayError(401, "Refused");

  const key = await activeNodeKey(nodeId, !renewing);
  const panel = await peekPanelIdentity();
  if (!key || !panel) {
    if (!renewing) noteFailedOpening();
    throw new GatewayError(403, "Refused");
  }

  const challenge = issueChallenge(nodeId, panel.generation);
  return runnerJson({
    challenge,
    generation: panel.generation,
    signature: signBytes(panel.privateKey, statement("challenge", nodeId, challenge, panel.generation)),
  });
});
