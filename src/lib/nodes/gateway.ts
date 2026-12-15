import "server-only";

import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { isNodeId, NODE_HEADER, ProtocolError, type NodeRole } from "@/host/protocol/messages";
import { PanelKeyUnreadable } from "./identity";
import { GatewayError, limitNode, noteFailedOpening } from "./limits";
import { findSession, type RunnerSession } from "./sessions";
import { touch } from "./presence";

/**
 * What every runner route does before it does anything: who is calling,
 * and whether that is still allowed. Refuses when in doubt.
 */

const TOKEN = /^Bearer ([A-Za-z0-9_-]{43})$/;

/**
 * The node whose session a request carries, for the routes that open a new
 * session: a runner renews with the session it holds, counted as the node,
 * not against the address. Null when there is no good session: the request
 * is then one without a session.
 */
export function renewingNode(req: Request): string | null {
  const nodeId = req.headers.get(NODE_HEADER);
  const match = TOKEN.exec(req.headers.get("authorization") ?? "");
  if (!isNodeId(nodeId) || !match) return null;
  const session = findSession(match[1]);
  if (!session || session.nodeId !== nodeId) return null;
  limitNode(nodeId);
  return nodeId;
}

/**
 * The nodes that are active, with their keys, from the database at most
 * once a minute (and again after an enrollment or a revoke): what the session
 * routes look at for callers without a session, instead of a lookup per
 * request.
 */
const ACTIVE_FOR_MS = 60_000;

declare global {
  var aetheraActiveNodes: { at: number; keys: Promise<Map<string, string>> } | undefined;
}

export function activeNodes(now = Date.now()): Promise<Map<string, string>> {
  const cached = globalThis.aetheraActiveNodes;
  if (cached && now - cached.at < ACTIVE_FOR_MS) return cached.keys;
  const keys = (async () => {
    await connectDB();
    const found = await NodeModel.find({ state: "active" }).select("_id publicKey").lean();
    return new Map(found.filter((n) => n.publicKey).map((n) => [String(n._id), n.publicKey as string]));
  })();
  const entry = { at: now, keys };
  globalThis.aetheraActiveNodes = entry;
  keys.catch(() => {
    if (globalThis.aetheraActiveNodes === entry) globalThis.aetheraActiveNodes = undefined;
  });
  return keys;
}

/**
 * The key of an active node, for a session route. For a caller without a
 * session, who can be anyone, from the list above: no database call per
 * request. For a runner renewing its session, from the database. Null for
 * any other node.
 */
export async function activeNodeKey(nodeId: string, withoutSession: boolean): Promise<string | null> {
  if (withoutSession) return (await activeNodes()).get(nodeId) ?? null;
  await connectDB();
  const node = await NodeModel.findById(nodeId).select("state publicKey").lean();
  return node?.state === "active" && node.publicKey ? node.publicKey : null;
}

/**
 * What a session route answers when opening a session without one failed:
 * the failure itself, or 429 once the caller is past its failures (see
 * `noteFailedOpening`). Only the caller's own failures (4xx, a request that
 * is not well-formed) are counted; one of the panel's (500) is passed on.
 */
export function failedOpening(req: Request, err: unknown): unknown {
  const callers = err instanceof ProtocolError || (err instanceof GatewayError && err.status < 500);
  if (!callers) return err;
  return noteFailedOpening(req) ? new GatewayError(429, "Too many requests") : err;
}

declare global {
  var aetheraRevokedNodes: { at: number; ids: Promise<Set<string>> } | undefined;
}

/**
 * Whether a node was revoked or removed, for the session routes: from a list
 * read at most once a minute (as the active ones are), never per request.
 * The panel tells a revoked runner so, signed (see the challenge route), so
 * that it stops asking; an unknown node id gets no such word.
 */
export async function isRevokedNode(nodeId: string, now = Date.now()): Promise<boolean> {
  let cached = globalThis.aetheraRevokedNodes;
  if (!cached || now - cached.at >= ACTIVE_FOR_MS) {
    const ids = (async () => {
      await connectDB();
      const found = await NodeModel.find({ state: { $in: ["revoked", "removed"] } }).select("_id").lean();
      return new Set(found.map((n) => String(n._id)));
    })();
    const entry = { at: now, ids };
    cached = globalThis.aetheraRevokedNodes = entry;
    ids.catch(() => {
      if (globalThis.aetheraRevokedNodes === entry) globalThis.aetheraRevokedNodes = undefined;
    });
  }
  return (await cached.ids).has(nodeId);
}

/** A node was enrolled or revoked: the next look asks the database. */
export function forgetActiveNodeIds(): void {
  globalThis.aetheraActiveNodes = undefined;
  globalThis.aetheraRevokedNodes = undefined;
}

export interface RunnerCaller {
  nodeId: string;
  session: RunnerSession;
  /** The node's role, as its record says (one from before roles is a servers node). */
  role: NodeRole;
}

/**
 * The node a request comes from: a session token that is good, for the node
 * the request names, whose record is still active and still has the key the
 * session was opened with. 401 otherwise: the runner opens a new session,
 * and a revoked node cannot. Says the node's role.
 */
export async function authenticateRunner(req: Request): Promise<RunnerCaller> {
  const nodeId = req.headers.get(NODE_HEADER);
  const match = TOKEN.exec(req.headers.get("authorization") ?? "");
  if (!isNodeId(nodeId) || !match) throw new GatewayError(401, "No session");

  const session = findSession(match[1]);
  if (!session || session.nodeId !== nodeId) throw new GatewayError(401, "No session");

  limitNode(nodeId);
  await connectDB();
  const node = await NodeModel.findById(nodeId).select("state publicKey role").lean();
  if (!node || node.state !== "active" || node.publicKey !== session.publicKey) {
    throw new GatewayError(401, "No session");
  }
  touch(nodeId);
  return { nodeId, session, role: node.role ?? "servers" };
}

/**
 * For the routes only a servers runner calls (events, the autonomy report,
 * stream data, bulk pieces): 403 for any other caller, before its body is
 * read. A CloudNet runner has no containers, streams or transfers.
 */
export function serversOnly(caller: RunnerCaller): RunnerCaller {
  if (caller.role !== "servers") throw new GatewayError(403, "Not a servers node");
  return caller;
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
      if (err instanceof GatewayError) return runnerJson({ ...err.extra, error: err.message }, err.status);
      if (err instanceof ProtocolError) return runnerJson({ error: err.message }, 400);
      // Said once, with what to do, where it was found.
      if (err instanceof PanelKeyUnreadable) return runnerJson({ error: "Internal error" }, 500);
      console.error("[nodes] A runner request failed:", err);
      return runnerJson({ error: "Internal error" }, 500);
    }
  };
}
