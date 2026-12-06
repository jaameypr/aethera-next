import "server-only";

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { b64url, fromB64url, sha256Hex } from "@/host/protocol/codec";
import { CHALLENGE_TTL_MS, SESSION_TTL_MS } from "@/host/protocol/messages";

/**
 * Challenges and sessions of runners, in the panel's memory.
 *
 * A session is bound to one node and to the key that opened it, and ends
 * after SESSION_TTL_MS unless the runner opens a new one. A panel restart
 * ends them all; a runner then opens a new one with its key, on its own.
 * Only the hash of a session token is kept.
 *
 * A challenge is not kept at all until it is used: it carries its own time
 * and a MAC under a key of this process over the node, the generation and
 * the runner's nonce. Asking for challenges in a node's name therefore takes
 * nothing from that node; a challenge is taken once, with its own nonce.
 */

export interface RunnerSession {
  /** The hash of its token: where it is kept. */
  key: string;
  /** The runner's nonce it was opened with: every order handed to it carries this. */
  id: string;
  nodeId: string;
  /** The node's key when the session was opened; a session outlives no change of key. */
  publicKey: string;
  expiresAt: number;
}

interface State {
  /** The key challenges are made with; a restart makes a new one. */
  challengeKey: Buffer;
  /** Challenges that opened a session, until they would have run out. */
  used: Map<string, number>;
  sessions: Map<string, RunnerSession>;
}

declare global {
  var aetheraRunnerSessions: State | undefined;
}

function state(): State {
  return (globalThis.aetheraRunnerSessions ??= {
    challengeKey: randomBytes(32),
    used: new Map(),
    sessions: new Map(),
  });
}

/** At most this many open sessions per node; the oldest goes first. */
const PER_NODE = 4;

function sweep(map: Map<string, { expiresAt: number }>, now: number): void {
  for (const [key, value] of map) if (value.expiresAt <= now) map.delete(key);
}

function keepPerNode(map: Map<string, { nodeId: string }>, nodeId: string): void {
  const own = [...map].filter(([, v]) => v.nodeId === nodeId);
  for (const [key] of own.slice(0, Math.max(0, own.length - PER_NODE + 1))) map.delete(key);
}

/** 16 random bytes, the time it runs out (8), and a MAC over both, the node and the generation (24). */
const CHALLENGE_BYTES = 48;

function challengeMac(nodeId: string, generation: number, nonce: string, head: Uint8Array): Buffer {
  return createHmac("sha256", state().challengeKey)
    .update(`aethera-challenge-mac-v1\n${nodeId}\n${generation}\n${nonce}\n`)
    .update(head)
    .digest()
    .subarray(0, 24);
}

export function issueChallenge(nodeId: string, generation: number, nonce: string): string {
  const head = Buffer.alloc(24);
  randomBytes(16).copy(head, 0);
  head.writeBigUInt64BE(BigInt(Date.now() + CHALLENGE_TTL_MS), 16);
  return b64url(Buffer.concat([head, challengeMac(nodeId, generation, nonce, head)]));
}

/**
 * Whether a challenge is one this panel gave to `nodeId` for `generation`
 * and the runner's `nonce`, still good and not used yet. Checking takes
 * nothing; `spendChallenge` uses it up once it opened a session.
 */
export function checkChallenge(challenge: string, nodeId: string, generation: number, nonce: string): boolean {
  let bytes: Buffer;
  try {
    bytes = fromB64url(challenge);
  } catch {
    return false;
  }
  if (bytes.length !== CHALLENGE_BYTES) return false;
  const head = bytes.subarray(0, 24);
  if (Number(head.readBigUInt64BE(16)) <= Date.now()) return false;
  if (!timingSafeEqual(bytes.subarray(24), challengeMac(nodeId, generation, nonce, head))) return false;
  return !state().used.has(challenge);
}

/** Uses a challenge up. False when it was used already (two at once with the same one). */
export function spendChallenge(challenge: string): boolean {
  const { used } = state();
  const now = Date.now();
  for (const [key, until] of used) if (until <= now) used.delete(key);
  if (used.has(challenge)) return false;
  used.set(challenge, now + CHALLENGE_TTL_MS);
  return true;
}

/** Opens a session for a node; `id` is the runner's nonce it was opened with. */
export function openSession(nodeId: string, publicKey: string, id: string): { token: string; expiresAt: number } {
  const { sessions } = state();
  const now = Date.now();
  sweep(sessions, now);
  keepPerNode(sessions, nodeId);
  const token = b64url(randomBytes(32));
  const expiresAt = now + SESSION_TTL_MS;
  const key = sha256Hex(token);
  sessions.set(key, { key, id, nodeId, publicKey, expiresAt });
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

/**
 * Ends every session of a node, at once. A challenge it was given opens
 * nothing more: the session route asks whether the node is active.
 */
export function endSessions(nodeId: string): void {
  const { sessions } = state();
  for (const [key, s] of sessions) if (s.nodeId === nodeId) sessions.delete(key);
}

/** Everything in memory, as after a restart. */
export function resetSessions(): void {
  globalThis.aetheraRunnerSessions = undefined;
}
