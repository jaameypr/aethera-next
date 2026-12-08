import "server-only";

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

/** The install script of this panel, run on a node as root with `flags`. */
export function scriptCommand(url: string, flags: string): string {
  return `curl -fsSL ${url}/api/nodes/install.sh | sudo sh -s -- ${flags}`;
}

export function installCommand(url: string, token: string): string {
  return scriptCommand(url, `--token ${token}`);
}

/** The command that updates a node's runner by hand; null while the panel has no https address. */
export function updateCommand(): string | null {
  const url = panelUrl();
  return url.ok ? scriptCommand(url.url, "--update") : null;
}
