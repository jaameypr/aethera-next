import type { KeyObject } from "node:crypto";
import { b64url, fromB64url } from "./codec";
import { isPublicKey, signBytes, verifyBytes } from "./keys";
import type { HostCapacity } from "../types";

/**
 * What a runner and the panel say to each other.
 *
 * Every request is started by the runner (design 5.4, spike "tunnel"):
 *
 *   enroll             token + the runner's public key → the panel's key, pinned
 *   session/challenge  → a challenge the panel signed, with its generation
 *   session            the challenge signed by the runner → a short session
 *   channel            a POST-opened event stream of orders (or `orders`, a
 *                      long poll: the same orders, one batch per request)
 *   answer             what came of an order
 *   heartbeat          "still here" (liveness, at least every 20 s)
 *   events             what happened on the node, from a fixed list
 *
 * Orders are signed by the panel's key over their exact bytes. A runner opens
 * only an order its pinned key signed for its own node.
 *
 * Everything a runner sends is checked here before the panel looks at it:
 * exact fields, types, lengths and ranges. Anything else is refused.
 */

// ---------------------------------------------------------------------------
// Numbers both sides keep to
// ---------------------------------------------------------------------------

/** A session lives this long unless the runner opens a new one. */
export const SESSION_TTL_MS = 5 * 60_000;
/** The runner opens a new session this often. */
export const SESSION_RENEW_MS = 2 * 60_000;
/** A challenge must be answered within this. */
export const CHALLENGE_TTL_MS = 60_000;
/** The runner says it is there at least this often. */
export const HEARTBEAT_EVERY_MS = 20_000;
/** Without a request from the runner for this long the node is offline. */
export const NODE_OFFLINE_AFTER_MS = 60_000;
/** No byte on the order stream for this long: the connection is dead (three heartbeats). */
export const READ_TIMEOUT_MS = 45_000;
/** Headers came but no line within this: the way between buffers; long polling is used. */
export const FIRST_LINE_TIMEOUT_MS = 10_000;
/** How long the panel holds a long-poll request that has nothing to hand out. */
export const LONG_POLL_HOLD_MS = 25_000;
/** One piece of bulk data per request (Next.js cuts bodies above 10 MB behind the middleware). */
export const PIECE_BYTES = 8 * 1024 * 1024;
/** How long an answer to an order may take before the panel gives up on it. */
export const ORDER_TIMEOUT_MS = 30_000;

export const RUNNER_ROUTES = {
  enroll: "/api/runner/enroll",
  challenge: "/api/runner/session/challenge",
  session: "/api/runner/session",
  channel: "/api/runner/channel",
  orders: "/api/runner/orders",
  heartbeat: "/api/runner/heartbeat",
  answer: "/api/runner/answer",
  events: "/api/runner/events",
  bulk: "/api/runner/bulk",
} as const;

/** The node a request is about, next to its session token (`Authorization: Bearer …`). */
export const NODE_HEADER = "x-aethera-node";
/** SHA-256 of a piece of bulk data, base64url. */
export const PIECE_HASH_HEADER = "x-aethera-sha256";

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

/** The orders a panel may give. There is no order to run a command. */
export const ORDER_TYPES = ["node.version", "node.capacity"] as const;
export type OrderType = (typeof ORDER_TYPES)[number];

/** Events a runner may report. None yet (servers on a node come with stage 3). */
export const EVENT_TYPES: readonly string[] = [];

export interface Order {
  /** Grows per node, also across panel restarts; a runner may see one twice after a reconnect. */
  id: number;
  type: string;
  args: unknown;
  nodeId: string;
  generation: number;
  issuedAt: number;
  /**
   * The session it is handed to: the nonce the runner opened that session
   * with. A runner carries out only orders of a session it holds.
   */
  session: string;
}

/** An order as it travels: its exact bytes and the panel's signature over them. */
export interface OrderEnvelope {
  order: string;
  sig: string;
}

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

function fail(message: string): never {
  throw new ProtocolError(message);
}

const encoder = new TextEncoder();

const PURPOSES = {
  enroll: "aethera-enroll-v1",
  enrolled: "aethera-enrolled-v1",
  challenge: "aethera-challenge-v1",
  session: "aethera-session-v1",
  order: "aethera-order-v1",
  address: "aethera-address-v1",
} as const;

/**
 * The bytes a signature is made over: the purpose and the parts, one per
 * line. A signature for one purpose is never one for another.
 */
export function statement(purpose: keyof typeof PURPOSES, ...parts: (string | number)[]): Uint8Array {
  for (const part of parts) {
    if (typeof part === "string" && /[\r\n]/.test(part)) fail("A part of a statement holds a line break");
  }
  return encoder.encode([PURPOSES[purpose], ...parts.map(String)].join("\n"));
}

function signed(purpose: "order" | "address", json: string): Uint8Array {
  return statement(purpose, b64url(encoder.encode(json)));
}

export function signOrder(privateKey: string | KeyObject, order: Order): OrderEnvelope {
  const json = JSON.stringify(order);
  return { order: b64url(encoder.encode(json)), sig: signBytes(privateKey, signed("order", json)) };
}

/**
 * The order in an envelope, if `panelKey` signed it for `nodeId`. Throws
 * otherwise. Whether its type is one the runner carries out is the runner's
 * to say.
 */
export function openOrder(envelope: unknown, panelKey: string, nodeId: string): Order {
  const e = envelope as Partial<OrderEnvelope> | null;
  if (!e || typeof e !== "object" || typeof e.order !== "string" || typeof e.sig !== "string") {
    fail("Not an order");
  }
  if (e.order.length > 64 * 1024) fail("An order of excessive size");
  let json: string;
  try {
    json = fromB64url(e.order).toString("utf-8");
  } catch {
    fail("Not an order");
  }
  if (!verifyBytes(panelKey, signed("order", json), e.sig)) fail("The order's signature is not the panel's");

  let order: Order;
  try {
    order = JSON.parse(json) as Order;
  } catch {
    fail("Not an order");
  }
  if (
    !order ||
    typeof order !== "object" ||
    !Number.isSafeInteger(order.id) ||
    order.id < 1 ||
    typeof order.type !== "string" ||
    typeof order.nodeId !== "string" ||
    !Number.isSafeInteger(order.generation) ||
    !Number.isSafeInteger(order.issuedAt) ||
    typeof order.session !== "string" ||
    order.session.length > 128
  ) {
    fail("Not an order");
  }
  if (order.nodeId !== nodeId) fail("The order is for another node");
  return order;
}

// ---------------------------------------------------------------------------
// The panel's generation and address
// ---------------------------------------------------------------------------

/**
 * A runner keeps the highest generation it has seen and refuses a panel with
 * a lower one (design 6.9: what keeps two panels apart).
 */
export function acceptGeneration(highest: number, offered: unknown): { ok: boolean; highest: number } {
  if (typeof offered !== "number" || !Number.isSafeInteger(offered) || offered < 1) {
    return { ok: false, highest };
  }
  if (offered < highest) return { ok: false, highest };
  return { ok: true, highest: offered };
}

export interface Announcement {
  url: string;
  generation: number;
  issuedAt: number;
}

export interface SignedAnnouncement {
  announcement: string;
  sig: string;
}

/** True for an https address the runner may talk to: no user, no fragment. */
export function isPanelUrl(text: unknown): text is string {
  if (typeof text !== "string" || text.length > 2048) return false;
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search;
  } catch {
    return false;
  }
}

export function signAnnouncement(privateKey: string | KeyObject, announcement: Announcement): SignedAnnouncement {
  const json = JSON.stringify(announcement);
  return { announcement: b64url(encoder.encode(json)), sig: signBytes(privateKey, signed("address", json)) };
}

/**
 * A new panel address, if the pinned key signed it. The runner follows an
 * address only then (design 6.5); when it tries it is its own decision.
 */
export function openAnnouncement(signedAnnouncement: unknown, panelKey: string): Announcement {
  const s = signedAnnouncement as Partial<SignedAnnouncement> | null;
  if (!s || typeof s.announcement !== "string" || typeof s.sig !== "string" || s.announcement.length > 8192) {
    fail("Not an announcement");
  }
  let json: string;
  try {
    json = fromB64url(s.announcement).toString("utf-8");
  } catch {
    fail("Not an announcement");
  }
  if (!verifyBytes(panelKey, signed("address", json), s.sig)) {
    fail("The announcement's signature is not the panel's");
  }
  const a = JSON.parse(json) as Announcement;
  if (!a || !Number.isSafeInteger(a.generation) || a.generation < 1 || !Number.isSafeInteger(a.issuedAt)) {
    fail("Not an announcement");
  }
  if (!isPanelUrl(a.url)) fail("A panel address must be https");
  return { url: a.url, generation: a.generation, issuedAt: a.issuedAt };
}

// ---------------------------------------------------------------------------
// Checking what a runner sends
// ---------------------------------------------------------------------------

const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,40})?$/;
const NODE_ID = /^[a-f0-9]{24}$/;
const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const ERROR_CODE = /^[A-Z][A-Z_]{0,63}$/;

function object(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("Not an object");
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!required.includes(key) && !optional.includes(key)) fail(`Unexpected field "${key}"`);
  }
  for (const key of required) if (!(key in o)) fail(`Missing field "${key}"`);
  return o;
}

function bytesOf(value: unknown, length: number, what: string): string {
  try {
    if (typeof value === "string" && value.length <= 128 && fromB64url(value).length === length) return value;
  } catch {
    // refused below
  }
  fail(`Not ${what}`);
}

export function isVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION.test(value);
}

function version(value: unknown): string {
  if (!isVersion(value)) fail("Not a version");
  return value;
}

/** A machine's host name as the panel shows it. */
export function isHostname(value: unknown): value is string {
  return typeof value === "string" && HOSTNAME.test(value);
}

export function isNodeId(value: unknown): value is string {
  return typeof value === "string" && NODE_ID.test(value);
}

function nodeId(value: unknown): string {
  if (!isNodeId(value)) fail("Not a node id");
  return value;
}

export interface EnrollRequest {
  token: string;
  publicKey: string;
  /** The runner's signature over statement("enroll", sha256 of the token, its public key). */
  proof: string;
  runnerVersion: string;
  hostname?: string;
}

export function parseEnrollRequest(body: unknown): EnrollRequest {
  const o = object(body, ["token", "publicKey", "proof", "runnerVersion"], ["hostname"]);
  if (!isPublicKey(o.publicKey)) fail("Not a public key");
  if (o.hostname !== undefined && !isHostname(o.hostname)) {
    fail("Not a host name");
  }
  return {
    token: bytesOf(o.token, 32, "a token"),
    publicKey: o.publicKey,
    proof: bytesOf(o.proof, 64, "a signature"),
    runnerVersion: version(o.runnerVersion),
    ...(o.hostname !== undefined ? { hostname: o.hostname as string } : {}),
  };
}

export interface ChallengeRequest {
  nodeId: string;
  /**
   * 32 random bytes of the runner's, new for every challenge. The panel signs
   * them with the challenge, and the session opened with it carries them.
   */
  nonce: string;
}

export function parseChallengeRequest(body: unknown): ChallengeRequest {
  const o = object(body, ["nodeId", "nonce"]);
  return { nodeId: nodeId(o.nodeId), nonce: bytesOf(o.nonce, 32, "a nonce") };
}

export interface SessionRequest {
  nodeId: string;
  /** The nonce the challenge was asked for with. */
  nonce: string;
  challenge: string;
  /** The runner's signature over statement("session", node id, nonce, challenge, generation). */
  signature: string;
  runnerVersion: string;
}

export function parseSessionRequest(body: unknown): SessionRequest {
  const o = object(body, ["nodeId", "nonce", "challenge", "signature", "runnerVersion"]);
  return {
    nodeId: nodeId(o.nodeId),
    nonce: bytesOf(o.nonce, 32, "a nonce"),
    challenge: bytesOf(o.challenge, 48, "a challenge"),
    signature: bytesOf(o.signature, 64, "a signature"),
    runnerVersion: version(o.runnerVersion),
  };
}

export interface Answer {
  orderId: number;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export function parseAnswer(body: unknown): Answer {
  const o = object(body, ["orderId", "ok"], ["result", "error"]);
  if (!Number.isSafeInteger(o.orderId) || (o.orderId as number) < 1) fail("Not an order id");
  if (typeof o.ok !== "boolean") fail("Not an answer");
  if (o.ok) {
    if (o.error !== undefined) fail("An answer is either a result or an error");
    return { orderId: o.orderId as number, ok: true, result: o.result };
  }
  if (o.result !== undefined) fail("An answer is either a result or an error");
  const e = object(o.error, ["code", "message"]);
  if (typeof e.code !== "string" || !ERROR_CODE.test(e.code)) fail("Not an error code");
  if (typeof e.message !== "string" || e.message.length > 500) fail("Not an error message");
  return { orderId: o.orderId as number, ok: false, error: { code: e.code, message: printable(e.message) } };
}

/**
 * Text from a runner as it may reach a log or a page: line breaks and tabs
 * become spaces, every other control or format character a "?".
 */
export function printable(text: string): string {
  return text.replace(/[\t\n\r\v\f\u2028\u2029]/g, " ").replace(/[\p{C}]/gu, "?");
}

const BYTES_MAX = 2 ** 53;

function amount(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > BYTES_MAX) {
    fail(`Not ${what}`);
  }
  return Math.floor(value);
}

function space(value: unknown): { total: number; free: number } | null {
  if (value === null) return null;
  const o = object(value, ["total", "free"]);
  const total = amount(o.total, "a size");
  const free = amount(o.free, "a size");
  if (free > total) fail("More free than there is");
  return { total, free };
}

export function parseCapacity(value: unknown): HostCapacity {
  const o = object(value, ["memory", "cores", "disk"]);
  const memory = space(o.memory);
  if (!memory) fail("Not a memory size");
  if (!Number.isSafeInteger(o.cores) || (o.cores as number) < 1 || (o.cores as number) > 4096) {
    fail("Not a number of cores");
  }
  const disk = object(o.disk, ["data", "backup"]);
  return {
    memory,
    cores: o.cores as number,
    disk: { data: space(disk.data), backup: space(disk.backup) },
  };
}

export function parseVersion(value: unknown): { version: string } {
  const o = object(value, ["version"]);
  return { version: version(o.version) };
}

/** What an order of each type answers, checked. */
export const ORDER_RESULTS: Record<OrderType, (result: unknown) => unknown> = {
  "node.version": parseVersion,
  "node.capacity": parseCapacity,
};

export function isOrderType(type: unknown): type is OrderType {
  return (ORDER_TYPES as readonly unknown[]).includes(type);
}
