import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { verifyBytes } from "@/host/protocol/keys";
import {
  HEARTBEAT_EVERY_MS,
  parseSessionRequest,
  SESSION_RENEW_MS,
  statement,
} from "@/host/protocol/messages";
import { runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { GatewayError, limitUnauthenticated, readJson } from "@/lib/nodes/limits";
import { touch } from "@/lib/nodes/presence";
import { openSession, takeChallenge } from "@/lib/nodes/sessions";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/session — the second half: the challenge signed with the
 * node's key opens a session for that node, good for a few minutes.
 */
export const POST = runnerRoute(async (req) => {
  limitUnauthenticated(req, "session");
  const request = parseSessionRequest(await readJson(req, 2048));

  const generation = takeChallenge(request.challenge, request.nodeId);
  if (generation === null) throw new GatewayError(401, "Refused");

  await connectDB();
  const node = await NodeModel.findById(request.nodeId).select("state publicKey").lean();
  if (!node || node.state !== "active" || !node.publicKey) throw new GatewayError(401, "Refused");
  const signed = statement("session", request.nodeId, request.challenge, generation);
  if (!verifyBytes(node.publicKey, signed, request.signature)) throw new GatewayError(401, "Refused");

  const { token, expiresAt } = openSession(request.nodeId, node.publicKey);
  await NodeModel.updateOne(
    { _id: request.nodeId, state: "active" },
    { $set: { runnerVersion: request.runnerVersion, lastSeenAt: new Date() } },
  );
  touch(request.nodeId);
  return runnerJson({ token, expiresAt, renewInMs: SESSION_RENEW_MS, heartbeatMs: HEARTBEAT_EVERY_MS });
});
