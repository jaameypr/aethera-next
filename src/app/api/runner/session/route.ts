import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { verifyBytes } from "@/host/protocol/keys";
import {
  HEARTBEAT_EVERY_MS,
  parseSessionRequest,
  PROTOCOL,
  SESSION_RENEW_MS,
  SESSION_TTL_MS,
  statement,
  type NodeRole,
} from "@/host/protocol/messages";
import { activeNodeKey, failedOpening, renewingNode, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { peekPanelIdentity } from "@/lib/nodes/identity";
import { clientAddress, GatewayError, readJson } from "@/lib/nodes/limits";
import { freshSession } from "@/lib/nodes/presence";
import { noteRunner } from "@/lib/nodes/runner-support";
import { checkChallenge, openSession, spendChallenge } from "@/lib/nodes/sessions";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/session — the second half: the challenge signed with the
 * node's key opens a session for that node, good for a few minutes. A
 * failed attempt uses nothing up; the challenge is spent when it opens one.
 * For a caller without a session, only a request that fails is counted, and
 * the database is asked only once the signature holds.
 */
export const POST = runnerRoute(async (req) => {
  const renewing = renewingNode(req);
  try {
    const request = parseSessionRequest(await readJson(req, 2048));
    if (renewing && renewing !== request.nodeId) throw new GatewayError(401, "Refused");
    const refused = () => new GatewayError(401, "Refused");

    const key = await activeNodeKey(request.nodeId, !renewing);
    if (!key) throw refused();
    const panel = await peekPanelIdentity();
    if (!panel || !checkChallenge(request.challenge, request.nodeId, panel.generation, request.nonce)) throw refused();
    const signed = statement("session", request.nodeId, request.nonce, request.challenge, panel.generation);
    if (!verifyBytes(key, signed, request.signature)) throw refused();
    // The list of active nodes may be a minute old: the database has the last word.
    if (!renewing && (await activeNodeKey(request.nodeId, false)) !== key) throw refused();
    if (!spendChallenge(request.challenge)) throw refused();

    // The session goes by the runner's nonce: the orders handed to it carry that.
    const { token } = openSession(request.nodeId, key, request.nonce);
    // Online only once the runner calls with the session (heartbeat, channel).
    await connectDB();
    const set: Record<string, unknown> = { runnerVersion: request.runnerVersion, runnerProtocol: request.protocol };
    if (!renewing) {
      // A new connection: compared once it calls (see presence).
      freshSession(request.nodeId);
      // Where it called from: offered as the players' address of the node.
      const from = clientAddress(req);
      if (/^[0-9a-f.:]{3,45}$/i.test(from)) set.seenAddress = from;
    }
    const node = await NodeModel.findOneAndUpdate({ _id: request.nodeId, state: "active" }, { $set: set })
      .select("role")
      .lean<{ role?: NodeRole }>();
    // What it speaks, and what it is for, decide whether the panel gives it work (runner-support.ts).
    noteRunner(request.nodeId, {
      version: request.runnerVersion,
      protocol: request.protocol,
      role: node?.role ?? "servers",
    });
    // How long, not until when: the runner's clock need not be the panel's.
    return runnerJson({
      token,
      expiresInMs: SESSION_TTL_MS,
      renewInMs: SESSION_RENEW_MS,
      heartbeatMs: HEARTBEAT_EVERY_MS,
      // What this panel speaks: a runner may say so in its log (it is not checked there).
      protocol: PROTOCOL,
    });
  } catch (err) {
    throw renewing ? err : failedOpening(req, err);
  }
});
