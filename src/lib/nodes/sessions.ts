import "server-only";

import { randomBytes } from "node:crypto";
import { b64url, sha256Hex } from "@/host/protocol/codec";
import { CHALLENGE_TTL_MS, SESSION_TTL_MS } from "@/host/protocol/messages";

/**
 * Challenges and sessions of runners, in the panel's memory.
 *
 * A session is bound to one node and to the key that opened it, and ends
 * after SESSION_TTL_MS unless the runner opens a new one. A panel restart
 * ends them all; a runner then opens a new one with its key, on its own.
 * Only the hash of a session token is kept.
 */

export interface RunnerSession {
  /** The hash of its token: where it is kept. */
  key: string;
  nodeId: string;
  /** The node's key when the session was opened; a session outlives no change of key. */
  publicKey: string;
  expiresAt: number;
}

interface Challenge {
  nodeId: string;
  generation: number;
  expiresAt: number;
}

interface State {
  challenges: Map<string, Challenge>;
  sessions: Map<string, RunnerSession>;
}

declare global {
  var aetheraRunnerSessions: State | undefined;
}

function state(): State {
  return (globalThis.aetheraRunnerSessions ??= { challenges: new Map(), sessions: new Map() });
}

/** At most this many open challenges and sessions per node; the oldest goes first. */
const PER_NODE = 4;
/** Over all nodes. A flood of challenges must not fill memory. */
const MAX_CHALLENGES = 10_000;

function sweep(map: Map<string, { expiresAt: number }>, now: number): void {
  for (const [key, value] of map) if (value.expiresAt <= now) map.delete(key);
}

function keepPerNode(map: Map<string, { nodeId: string }>, nodeId: string): void {
  const own = [...map].filter(([, v]) => v.nodeId === nodeId);
  for (const [key] of own.slice(0, Math.max(0, own.length - PER_NODE + 1))) map.delete(key);
}

export function issueChallenge(nodeId: string, generation: number): string | null {
  const { challenges } = state();
  const now = Date.now();
  if (challenges.size >= MAX_CHALLENGES) sweep(challenges, now);
  if (challenges.size >= MAX_CHALLENGES) return null;
  keepPerNode(challenges, nodeId);
  const challenge = b64url(randomBytes(32));
  challenges.set(challenge, { nodeId, generation, expiresAt: now + CHALLENGE_TTL_MS });
  return challenge;
}

/**
 * The generation a challenge was given with, if it was given to `nodeId` and
 * is still good. Used up either way: a challenge is taken once.
 */
export function takeChallenge(challenge: string, nodeId: string): number | null {
  const { challenges } = state();
  const found = challenges.get(challenge);
  challenges.delete(challenge);
  if (!found || found.nodeId !== nodeId || found.expiresAt <= Date.now()) return null;
  return found.generation;
}

export function openSession(nodeId: string, publicKey: string): { token: string; expiresAt: number } {
  const { sessions } = state();
  const now = Date.now();
  sweep(sessions, now);
  keepPerNode(sessions, nodeId);
  const token = b64url(randomBytes(32));
  const expiresAt = now + SESSION_TTL_MS;
  const key = sha256Hex(token);
  sessions.set(key, { key, nodeId, publicKey, expiresAt });
  return { token, expiresAt };
}

/**
 * Whether a session found before is still open: not ended since (revoked)
 * and not run out. A route that awaited something after it checked the
 * session asks again before it hands the node anything.
 */
export function isOpen(session: RunnerSession): boolean {
  return state().sessions.get(session.key) === session && session.expiresAt > Date.now();
}

/** The session a token opens, if it is still good. */
export function findSession(token: string): RunnerSession | null {
  const { sessions } = state();
  const key = sha256Hex(token);
  const found = sessions.get(key);
  if (!found) return null;
  if (found.expiresAt <= Date.now()) {
    sessions.delete(key);
    return null;
  }
  return found;
}

/** Ends every session and challenge of a node, at once. */
export function endSessions(nodeId: string): void {
  const { sessions, challenges } = state();
  for (const [key, s] of sessions) if (s.nodeId === nodeId) sessions.delete(key);
  for (const [key, c] of challenges) if (c.nodeId === nodeId) challenges.delete(key);
}

export function resetSessions(): void {
  state().sessions.clear();
  state().challenges.clear();
}
