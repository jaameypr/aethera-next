import { signBytes } from "@/host/protocol/keys";
import { parseChallengeRequest, statement } from "@/host/protocol/messages";
import { activeNodeKey, failedOpening, isRevokedNode, renewingNode, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { peekPanelIdentity } from "@/lib/nodes/identity";
import { GatewayError, readJson } from "@/lib/nodes/limits";
import { issueChallenge } from "@/lib/nodes/sessions";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/session/challenge — the first half of opening a session:
 * a challenge for an enrolled node, with the panel's generation, both signed
 * by the panel so the runner can hold them against the key it pinned.
 *
 * A runner renews with the session it holds (counted as its node). For a
 * caller without one, nodes are looked up in a list read at most once a
 * minute, never per request, and only a request that fails is counted (per
 * address and over all callers); one that holds is never refused. Nothing
 * is kept for a challenge until it is used. The runner's nonce is signed
 * with the challenge, and the challenge opens a session only with it.
 */
export const POST = runnerRoute(async (req) => {
  const renewing = renewingNode(req);
  try {
    const { nodeId, nonce } = parseChallengeRequest(await readJson(req, 1024));
    if (renewing && renewing !== nodeId) throw new GatewayError(401, "Refused");

    // The node first: an installation without nodes looks up nothing more.
    const key = await activeNodeKey(nodeId, !renewing);
    const panel = key ? await peekPanelIdentity() : null;
    if (!key || !panel) {
      // A node whose key was taken away is told so, signed with the panel's key
      // for this request's nonce: a runner that reads it stops asking until it
      // is enrolled again. Nothing but this signature says "revoked" (a proxy's
      // 403 never does), and an unknown node id gets the same plain refusal as before.
      if (!key && (await isRevokedNode(nodeId))) {
        const own = await peekPanelIdentity();
        if (own) {
          // With the panel's generation, signed: a runner takes the word of a
          // panel of the generation it has seen, not of an older copy of it.
          throw new GatewayError(403, "Refused", {
            generation: own.generation,
            revoked: signBytes(own.privateKey, statement("revoked", nodeId, nonce, own.generation)),
          });
        }
      }
      throw new GatewayError(403, "Refused");
    }

    // Signed with the runner's nonce: the runner takes only a challenge given for its own request.
    const challenge = issueChallenge(nodeId, panel.generation, nonce);
    return runnerJson({
      challenge,
      generation: panel.generation,
      signature: signBytes(panel.privateKey, statement("challenge", nodeId, nonce, challenge, panel.generation)),
    });
  } catch (err) {
    throw renewing ? err : failedOpening(req, err);
  }
});
