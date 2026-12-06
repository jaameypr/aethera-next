import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { verifyBytes } from "@/host/protocol/keys";
import {
  HEARTBEAT_EVERY_MS,
  parseSessionRequest,
  SESSION_RENEW_MS,
  SESSION_TTL_MS,
  statement,
} from "@/host/protocol/messages";
import { activeNodeKey, renewingNode, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { peekPanelIdentity } from "@/lib/nodes/identity";
import { GatewayError, limitOpeningAddress, noteFailedOpening, readJson } from "@/lib/nodes/limits";
import { checkChallenge, openSession, spendChallenge } from "@/lib/nodes/sessions";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/session — the second half: the challenge signed with the
 * node's key opens a session for that node, good for a few minutes. A
 * failed attempt uses nothing up; the challenge is spent when it opens one.
 */
export const POST = runnerRoute(async (req) => {
  const renewing = renewingNode(req);
  if (!renewing) limitOpeningAddress(req);
  const request = parseSessionRequest(await readJson(req, 2048));
  if (renewing && renewing !== request.nodeId) throw new GatewayError(401, "Refused");
  const refused = () => {
    if (!renewing) noteFailedOpening();
    return new GatewayError(401, "Refused");
  };

  const panel = await peekPanelIdentity();
  if (!panel || !checkChallenge(request.challenge, request.nodeId, panel.generation, request.nonce)) throw refused();
  const key = await activeNodeKey(request.nodeId, !renewing);
  if (!key) throw refused();
  const signed = statement("session", request.nodeId, request.nonce, request.challenge, panel.generation);
  if (!verifyBytes(key, signed, request.signature)) throw refused();
  if (!spendChallenge(request.challenge)) throw refused();

  // The session goes by the runner's nonce: the orders handed to it carry that.
  const { token } = openSession(request.nodeId, key, request.nonce);
  // Online only once the runner calls with the session (heartbeat, channel).
  await connectDB();
  await NodeModel.updateOne(
    { _id: request.nodeId, state: "active" },
    { $set: { runnerVersion: request.runnerVersion } },
  );
  // How long, not until when: the runner's clock need not be the panel's.
  return runnerJson({
    token,
    expiresInMs: SESSION_TTL_MS,
    renewInMs: SESSION_RENEW_MS,
    heartbeatMs: HEARTBEAT_EVERY_MS,
  });
});
