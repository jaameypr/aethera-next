import "server-only";

import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { isNodeId, NODE_HEADER, ProtocolError } from "@/host/protocol/messages";
import { PanelKeyUnreadable } from "./identity";
import { GatewayError, limitNode } from "./limits";
import { findSession, type RunnerSession } from "./sessions";
import { touch } from "./presence";

/**
 * What every runner route does before it does anything: who is calling,
 * and whether that is still allowed. Refuses when in doubt.
 */

const TOKEN = /^Bearer ([A-Za-z0-9_-]{43})$/;

export interface RunnerCaller {
  nodeId: string;
  session: RunnerSession;
}

/**
 * The node a request comes from: a session token that is good, for the node
 * the request names, whose record is still active and still has the key the
 * session was opened with. 401 otherwise: the runner opens a new session,
 * and a revoked node cannot.
 */
export async function authenticateRunner(req: Request): Promise<RunnerCaller> {
  const nodeId = req.headers.get(NODE_HEADER);
  const match = TOKEN.exec(req.headers.get("authorization") ?? "");
  if (!isNodeId(nodeId) || !match) throw new GatewayError(401, "No session");

  const session = findSession(match[1]);
  if (!session || session.nodeId !== nodeId) throw new GatewayError(401, "No session");

  limitNode(nodeId);
  await connectDB();
  const node = await NodeModel.findById(nodeId).select("state publicKey").lean();
  if (!node || node.state !== "active" || node.publicKey !== session.publicKey) {
    throw new GatewayError(401, "No session");
  }
  touch(nodeId);
  return { nodeId, session };
}

const NO_STORE = { "Cache-Control": "no-store" };

export function runnerJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/**
 * Wraps a runner route: a refusal becomes its status, input that is not
 * well-formed a 400, and anything unexpected a 500 that says nothing more.
 */
export function runnerRoute<C>(
  handler: (req: Request, context: C) => Promise<Response>,
): (req: Request, context: C) => Promise<Response> {
  return async (req, context) => {
    try {
      return await handler(req, context);
    } catch (err) {
      if (err instanceof GatewayError) return runnerJson({ error: err.message }, err.status);
      if (err instanceof ProtocolError) return runnerJson({ error: err.message }, 400);
      // Said once, with what to do, where it was found.
      if (err instanceof PanelKeyUnreadable) return runnerJson({ error: "Internal error" }, 500);
      console.error("[nodes] A runner request failed:", err);
      return runnerJson({ error: "Internal error" }, 500);
    }
  };
}
