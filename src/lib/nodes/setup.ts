import "server-only";

import {
  CLOUDNET_NODE_PORT,
  CLOUDNET_REST_PORT,
  PORT_MIN,
  PROXY_PORT_DEFAULT,
  WIREGUARD_PORT,
} from "@/host/protocol/cloudnet";
import { isVersion } from "@/host/protocol/messages";
import { LOCAL_PROXY_PORT_DEFAULT } from "@/host/rules/local-node";

/**
 * What the panel needs before it can add a node: an https address runners
 * can reach it at (APP_PUBLIC_URL; a runner talks to nothing else), and the
 * runner image of its own version, pinned by digest (AETHERA_RUNNER_IMAGE,
 * set when the panel image is built).
 */

export type SetupProblem = "missing" | "not-https" | "no-runner-image";

export type NodeSetup = { ready: true; panelUrl: string; runnerImage: string } | { ready: false; reason: SetupProblem };

/** Only what an address needs, so it can stand in a shell script as it is. */
const SAFE_ORIGIN = /^https:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/;
/** registry/path:tag@sha256:digest */
const PINNED_IMAGE = /^[a-z0-9]+(?:[._/:-][a-z0-9]+)*@sha256:[a-f0-9]{64}$/;

export function panelUrl(): { ok: true; url: string } | { ok: false; reason: "missing" | "not-https" } {
  const raw = process.env.APP_PUBLIC_URL?.trim();
  if (!raw) return { ok: false, reason: "missing" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not-https" };
  }
  if (url.protocol !== "https:" || !SAFE_ORIGIN.test(url.origin)) return { ok: false, reason: "not-https" };
  return { ok: true, url: url.origin };
}

export function runnerImage(): string | null {
  const image = process.env.AETHERA_RUNNER_IMAGE?.trim();
  return image && image.length <= 300 && PINNED_IMAGE.test(image) ? image : null;
}

export function nodeSetup(): NodeSetup {
  const address = panelUrl();
  if (!address.ok) return { ready: false, reason: address.reason };
  const image = runnerImage();
  if (!image) return { ready: false, reason: "no-runner-image" };
  return { ready: true, panelUrl: address.url, runnerImage: image };
}

// ---------------------------------------------------------------------------
// CloudNet nodes
// ---------------------------------------------------------------------------

/**
 * The CloudNet runner a release panel installs: its version and the SHA-256
 * of its single executable for each architecture, as the release wrote them
 * into AETHERA_CLOUDNET_RUNNER ("<version> <sha256-amd64> <sha256-arm64>").
 * A build without one (an edge or development build) cannot add CloudNet
 * nodes: only a release has a signed executable.
 */
export interface CloudnetRunnerPin {
  version: string;
  sha256: { amd64: string; arm64: string };
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

/** The pinned CloudNet runner; null when the value is missing or anything but the exact form. */
export function cloudnetRunner(): CloudnetRunnerPin | null {
  const raw = process.env.AETHERA_CLOUDNET_RUNNER;
  if (typeof raw !== "string") return null;
  const parts = raw.trim().split(" ");
  if (parts.length !== 3) return null;
  const [version, amd64, arm64] = parts;
  // A version as the runner reports its own (messages.ts), which the install script takes.
  if (!isVersion(version)) return null;
  if (!SHA256_HEX.test(amd64) || !SHA256_HEX.test(arm64)) return null;
  return { version, sha256: { amd64, arm64 } };
}

export type CloudnetSetup =
  | { ready: true; panelUrl: string; runner: CloudnetRunnerPin }
  | { ready: false; reason: "missing" | "not-https" | "no-cloudnet-runner" };

/** What the panel needs before it can add a CloudNet node: its https address and a pinned CloudNet runner. */
export function cloudnetSetup(): CloudnetSetup {
  const address = panelUrl();
  if (!address.ok) return { ready: false, reason: address.reason };
  const runner = cloudnetRunner();
  if (!runner) return { ready: false, reason: "no-cloudnet-runner" };
  return { ready: true, panelUrl: address.url, runner };
}

/**
 * Whether the panel refuses `port` on a CloudNet node before it asks the
 * node: every port below 1024, CloudNet's node and REST ports, and the
 * WireGuard port. The node also refuses its SSH ports, which only it knows.
 */
export function isPanelReservedPort(port: number): boolean {
  return port < PORT_MIN || port === CLOUDNET_NODE_PORT || port === CLOUDNET_REST_PORT || port === WIREGUARD_PORT;
}

/** A port a CloudNet node's proxy may listen on: a whole number from 1024 to 65535 the panel does not reserve. */
export function isProxyPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port <= 65535 && !isPanelReservedPort(port);
}

/**
 * The command that installs a CloudNet node: its token, its role, and its
 * proxy's port unless it is the install's own (25565; on the panel's machine,
 * with `forceLocal`, 44950).
 */
export function cloudnetInstallCommand(
  url: string,
  token: string,
  proxyPort: number,
  options: { forceLocal?: boolean } = {},
): string {
  const own = options.forceLocal ? LOCAL_PROXY_PORT_DEFAULT : PROXY_PORT_DEFAULT;
  const local = options.forceLocal ? " --force-local" : "";
  const proxy = proxyPort === own ? "" : ` --proxy-port ${proxyPort}`;
  return scriptCommand(url, `--token ${token} --role cloudnet${local}${proxy}`);
}

/** The install script of this panel, run on a node as root with `flags`. */
export function scriptCommand(url: string, flags: string): string {
  return `curl -fsSL ${url}/api/nodes/install.sh | sudo sh -s -- ${flags}`;
}

export function installCommand(url: string, token: string): string {
  return scriptCommand(url, `--token ${token}`);
}

/** The command that updates a CloudNet node's runner by hand; null while the panel cannot set up one (its script then has no runner). */
export function cloudnetUpdateCommand(): string | null {
  const setup = cloudnetSetup();
  return setup.ready ? scriptCommand(setup.panelUrl, "--role cloudnet --update") : null;
}

/** The command that updates a servers node's runner by hand; null while the panel has no https address. */
export function updateCommand(): string | null {
  const url = panelUrl();
  return url.ok ? scriptCommand(url.url, "--update") : null;
}

/**
 * The command that takes a CloudNet node off its machine (install-cloudnet-remove.ts):
 * CloudNet's data and the backups stay there, readable by root only, unless
 * `purge` deletes them too. Null while the panel has no https address.
 */
export function cloudnetUninstallCommand(options: { purge?: boolean } = {}): string | null {
  const url = panelUrl();
  return url.ok ? scriptCommand(url.url, `--role cloudnet --uninstall${options.purge ? " --purge" : ""}`) : null;
}
