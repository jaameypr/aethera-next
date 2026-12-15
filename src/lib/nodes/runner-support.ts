import { PROTOCOL, PROTOCOL_MIN, type NodeRole } from "@/host/protocol/messages";
import { compareVersions } from "@/host/protocol/semver";
import { APP_VERSION } from "@/lib/version";
import { runnerImage } from "./setup";

/**
 * Which runners the panel serves (design 6.13). Runner and panel carry the
 * same version; the panel serves runners of its own version and of the one
 * before, and only those that speak a protocol it knows (messages.ts,
 * PROTOCOL_MIN..PROTOCOL).
 *
 *   current   its own version and the panel's runner image
 *   update    served, with an update waiting: another patch, the release
 *             before, or another image than the panel's
 *   too-old   not served: an older release or protocol (every runner from
 *             before the protocol number)
 *   too-new   not served: a newer release or protocol than the panel's
 *
 * A node whose runner is not served is treated as one the panel cannot
 * reach for work (presence.isOnline): no order but its version, capacity and
 * the update goes to it, its servers keep running and keep their stored
 * status, and the pages say why and show the way out.
 *
 * A CloudNet runner has no image: the protocol rules are the same, and it is
 * current when its version is the panel's, and has an update waiting below
 * it, to the version the panel pins (node-update.service.ts). Above it, it is
 *
 *   newer     served, without an update: a CloudNet runner only ever takes a
 *             newer version than its own
 */

export type RunnerSupport = "current" | "update" | "newer" | "too-old" | "too-new";

export interface RunnerFacts {
  /** The version the runner says; null when it gave none the panel can read. */
  version: string | null;
  protocol: number;
  /** The image its container runs, pinned by digest, when it says so. */
  image?: string | null;
  /** The node's role, as its record says; servers when not said. */
  role?: NodeRole;
}

export interface PanelFacts {
  version: string;
  /** The panel's runner image (AETHERA_RUNNER_IMAGE), pinned by digest; null when unset. */
  image: string | null;
}

interface Line {
  major: number;
  minor: number;
  patch: number;
}

function line(version: string | null): Line | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!m) return null;
  const parsed = { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
  // 0.0.0 is a build that does not know its version (development, tests).
  if (parsed.major === 0 && parsed.minor === 0 && parsed.patch === 0) return null;
  return parsed;
}

/** The digest of a reference pinned by one ("…@sha256:<hex>"), else null. */
export function imageDigest(reference: string | null | undefined): string | null {
  const m = /@(sha256:[a-f0-9]{64})$/.exec(reference ?? "");
  return m ? m[1] : null;
}

export function runnerSupport(runner: RunnerFacts, panel: PanelFacts): RunnerSupport {
  if (runner.protocol < PROTOCOL_MIN) return "too-old";
  if (runner.protocol > PROTOCOL) return "too-new";
  if (runner.role === "cloudnet") {
    if (runner.version === panel.version) return "current";
    // Only against a panel that knows its version (line).
    const ahead = runner.version && line(panel.version) ? compareVersions(runner.version, panel.version) : null;
    return ahead !== null && ahead > 0 ? "newer" : "update";
  }

  let update = false;
  const r = line(runner.version);
  const p = line(panel.version);
  if (r && p) {
    const rank = (l: Line) => l.major * 100_000 + l.minor;
    if (rank(r) > rank(p)) return "too-new";
    const sameLine = r.major === p.major && r.minor === p.minor;
    // The release before: the minor one below, or after a new major version the last line of the one before.
    const before = (r.major === p.major && r.minor === p.minor - 1) || (p.minor === 0 && r.major === p.major - 1);
    if (!sameLine && !before) return "too-old";
    update = !sameLine || r.patch !== p.patch;
  }

  const theirs = imageDigest(runner.image);
  const ours = imageDigest(panel.image);
  if (theirs && ours && theirs !== ours) update = true;
  return update ? "update" : "current";
}

export function isServed(support: RunnerSupport): boolean {
  return support === "current" || support === "update" || support === "newer";
}

/** The panel itself: its version and its runner image. */
export function panelFacts(): PanelFacts {
  return { version: APP_VERSION, image: runnerImage() };
}

// ---------------------------------------------------------------------------
// What each node's runner said in this process
// ---------------------------------------------------------------------------

declare global {
  var aetheraRunnerFacts: Map<string, RunnerFacts> | undefined;
}

function facts(): Map<string, RunnerFacts> {
  return (globalThis.aetheraRunnerFacts ??= new Map());
}

/**
 * What a node's runner said when it opened its session (and later, of its
 * image). The role is the node's, from its record: kept when not said again.
 */
export function noteRunner(nodeId: string, said: RunnerFacts): void {
  const before = facts().get(nodeId);
  facts().set(nodeId, {
    ...said,
    image: said.image ?? (before?.version === said.version ? before?.image : null),
    role: said.role ?? before?.role ?? "servers",
  });
}

export function runnerFactsOf(nodeId: string): RunnerFacts | null {
  return facts().get(nodeId) ?? null;
}

export function supportOf(nodeId: string): RunnerSupport | null {
  const said = facts().get(nodeId);
  return said ? runnerSupport(said, panelFacts()) : null;
}

/**
 * Whether the panel gives this node work. A node it has not heard from in
 * this process has no session, and is not online in any case.
 */
export function servedNode(nodeId: string): boolean {
  const support = supportOf(nodeId);
  return support === null || isServed(support);
}

/** Why a node is not served, for a log or an error; null when it is. */
export function notServedMessage(nodeId: string): string | null {
  const support = supportOf(nodeId);
  if (support === "too-old") {
    return "The runner on this node is too old for this panel: update it (Admin → Nodes), or revoke the node";
  }
  if (support === "too-new") {
    return "The runner on this node is newer than this panel: update the panel first";
  }
  return null;
}

export function forgetRunner(nodeId: string): void {
  facts().delete(nodeId);
}

/** For tests. */
export function forgetRunners(): void {
  facts().clear();
}
