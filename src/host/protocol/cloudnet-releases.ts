import { createHash } from "node:crypto";
import { fail, list, object, text } from "./check";

/**
 * The CloudNet versions this build installs and updates to, each with the
 * exact bytes of its files (SHA-256), and what panel and runner say about an
 * update of CloudNet.
 *
 * The list is compiled into the panel (the install script is made from it),
 * the runner and its root helper, and is the only place a version comes
 * from: the helper puts no CloudNet in place whose files are not named here,
 * whatever the panel or the runner say. It reaches a node with the runner,
 * whose build the release key signed. So a new CloudNet version comes with a
 * release of Aethera: panel first, then the runner, then CloudNet.
 *
 * To add a version: its four files and their SHA-256s (Maven Central
 * publishes them; `jar` is the launcher as it lies in the zip), as the last
 * of the list. A version that needs another Java than the install's
 * (cloudnet-pins.ts) is not added before updates can install one.
 */

export interface CloudnetFile {
  /** The name it is downloaded as. */
  name: string;
  /** https only. */
  url: string;
  /** Of the download: 64 lower-case hex digits. */
  sha256: string;
  /** Where it goes in CloudNet's folder; "zip:<file>" takes that file out of the zip, at the top. */
  to: string;
  /** For a zip: the SHA-256 of the file taken out of it. */
  inner?: string;
}

export interface CloudnetRelease {
  version: string;
  files: readonly CloudnetFile[];
}

/** Oldest first; the last is what an install puts on a node, and what a network is updated to. */
export const CLOUDNET_RELEASES: readonly CloudnetRelease[] = [
  {
    version: "4.0.0-RC17",
    files: [
      {
        name: "CloudNet.zip",
        url: "https://github.com/CloudNetService/CloudNet/releases/download/4.0.0-RC17/CloudNet.zip",
        sha256: "30a2139949df73121c27d6af38917ffccaee646673a82f2ba290d539f71d0bf1",
        to: "zip:launcher.jar",
        inner: "42cb66038056309d20d1be4b84e442b3e686d7ada726fced1de63f23341c1439",
      },
      {
        name: "node-impl-4.0.0-RC17-all.jar",
        url: "https://repo1.maven.org/maven2/eu/cloudnetservice/cloudnet/node-impl/4.0.0-RC17/node-impl-4.0.0-RC17-all.jar",
        sha256: "88025ba623522f7162c81c33bb70180ed3d9e4a5a2da83825d981d30524145da",
        to: "cloudnet.jar",
      },
      {
        name: "cloudnet-rest.jar",
        url: "https://github.com/CloudNetService/module-rest/releases/download/0.5.1/cloudnet-rest.jar",
        sha256: "322649f0b46d2668a1b37f818453d9e00233d2cb9d3b8b8c53c259d2710dc747",
        to: "modules/CloudNet-Rest.jar",
      },
      {
        name: "bridge-impl-4.0.0-RC17-all.jar",
        url: "https://repo1.maven.org/maven2/eu/cloudnetservice/cloudnet/bridge-impl/4.0.0-RC17/bridge-impl-4.0.0-RC17-all.jar",
        sha256: "bca851a8b15a47900147d6ebc6dac87ac31fde0d573f09bf7e7d0f1e103aa3b9",
        to: "modules/CloudNet-Bridge.jar",
      },
    ],
  },
];

/** What an install puts on a node, and what a network is updated to. */
export const CLOUDNET_CURRENT: CloudnetRelease = CLOUDNET_RELEASES[CLOUDNET_RELEASES.length - 1];

/** The release of `version`, or null when this build does not support it. */
export function cloudnetRelease(version: string, releases: readonly CloudnetRelease[] = CLOUDNET_RELEASES): CloudnetRelease | null {
  return releases.find((r) => r.version === version) ?? null;
}

/** A file as it lies in CloudNet's folder: its path there, and the SHA-256 of exactly that file. */
export interface PlacedFile {
  path: string;
  sha256: string;
}

export function placedFiles(release: CloudnetRelease): PlacedFile[] {
  return release.files.map((f) => {
    if (!f.to.startsWith("zip:")) return { path: f.to, sha256: f.sha256 };
    if (!f.inner) throw new Error(`${f.name} of CloudNet ${release.version} names no SHA-256 of its file`);
    return { path: f.to.slice("zip:".length), sha256: f.inner };
  });
}

/** The name a placed file has outside CloudNet's folder: its last part, one for each file of a release. */
export function placedName(file: PlacedFile): string {
  return file.path.slice(file.path.lastIndexOf("/") + 1);
}

/**
 * One SHA-256 over a release's version and files. The panel's order names it
 * and the runner compares it with its own: both mean the same bytes.
 */
export function releaseDigest(release: CloudnetRelease): string {
  const lines = placedFiles(release).map((f) => `${f.sha256}  ${f.path}`);
  return createHash("sha256").update([release.version, ...lines].join("\n")).digest("hex");
}

const VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-RC(\d{1,6})(?:\.(\d{1,6}))?)?$/;

/**
 * The order of two CloudNet versions ("4.0.0-RC9" before "4.0.0-RC17",
 * before "4.0.0"); null when either has another form, so nobody takes it for
 * newer. Not semver's order: that compares "RC9" and "RC17" as words.
 */
export function compareCloudnetVersions(a: string, b: string): number | null {
  const parts = (v: string) => {
    const m = VERSION.exec(v);
    if (!m) return null;
    const final = m[4] === undefined;
    return [Number(m[1]), Number(m[2]), Number(m[3]), final ? 1 : 0, Number(m[4] ?? 0), Number(m[5] ?? 0)];
  };
  const x = parts(a);
  const y = parts(b);
  if (!x || !y) return null;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return Math.sign(x[i] - y[i]);
  return 0;
}

// ---------------------------------------------------------------------------
// The order, and what a runner says of an update
// ---------------------------------------------------------------------------

/**
 * `cloudnet.updateCloudnet`: which update (an id the panel makes, so that its
 * end can be told from another's), to which version, and releaseDigest of it.
 */
export interface CloudnetUpdateOrder {
  id: string;
  version: string;
  digest: string;
}

/** How an update of CloudNet ended, as the node says it. */
export interface CloudnetUpdateResult {
  id: string;
  from: string;
  version: string;
  ok: boolean;
  at: string;
  /** Why it failed. */
  reason?: string;
  /** After a failure: whether CloudNet runs with the version before again. */
  back?: boolean;
  /** Static services that ran before the update: those that run again, and those to start by hand. */
  started: string[];
  missing: string[];
  /** CloudNet did not say which of them ran, so none is named. */
  unread?: true;
}

/** `cloudnet.updateState`: CloudNet's version by root's record on the node, an update at work, and the last one. */
export interface CloudnetUpdateState {
  installed: string;
  running: { id: string; version: string; step: "download" | "stop" | "start" | "back" } | null;
  last: CloudnetUpdateResult | null;
}

export const UPDATE_ID = /^[a-z0-9]{8,40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const STEPS = ["download", "stop", "start", "back"] as const;
export const UPDATE_REASON_MAX = 500;
/** Static services named in a result, and how long a name is at most. */
export const UPDATE_SERVICES_MAX = 200;
export const SERVICE_NAME_MAX = 100;

export function isUpdateId(value: unknown): value is string {
  return typeof value === "string" && UPDATE_ID.test(value);
}

function version(value: unknown): string {
  const v = text(value, 64, "a CloudNet version");
  if (!v || /\p{C}/u.test(v)) fail("Not a CloudNet version");
  return v;
}

export function parseCloudnetUpdateOrder(value: unknown): CloudnetUpdateOrder {
  const o = object(value, ["id", "version", "digest"]);
  if (!isUpdateId(o.id)) fail("Not an update's id");
  if (typeof o.digest !== "string" || !DIGEST.test(o.digest)) fail("Not a digest");
  return { id: o.id, version: version(o.version), digest: o.digest };
}

const names = (value: unknown) => list(value, UPDATE_SERVICES_MAX, "services").map((one) => text(one, SERVICE_NAME_MAX, "a service's name"));

export function parseCloudnetUpdateResult(value: unknown): CloudnetUpdateResult {
  const o = object(value, ["id", "from", "version", "ok", "at", "started", "missing"], ["reason", "back", "unread"]);
  if (!isUpdateId(o.id)) fail("Not an update's id");
  if (typeof o.ok !== "boolean") fail("Not an update's end");
  if (typeof o.at !== "string" || o.at.length > 40 || Number.isNaN(Date.parse(o.at))) fail("Not a time");
  if (o.back !== undefined && typeof o.back !== "boolean") fail("Not an update's end");
  if (o.ok === (o.reason !== undefined)) fail("Not an update's end");
  if (o.unread !== undefined && o.unread !== true) fail("Not an update's end");
  return {
    id: o.id,
    from: version(o.from),
    version: version(o.version),
    ok: o.ok,
    at: o.at,
    ...(o.reason !== undefined ? { reason: text(o.reason, UPDATE_REASON_MAX, "a reason") } : {}),
    ...(o.back !== undefined ? { back: o.back } : {}),
    started: names(o.started),
    missing: names(o.missing),
    ...(o.unread ? { unread: true as const } : {}),
  };
}

export function parseCloudnetUpdateState(value: unknown): CloudnetUpdateState {
  const o = object(value, ["installed", "running", "last"]);
  let running: CloudnetUpdateState["running"] = null;
  if (o.running !== null) {
    const r = object(o.running, ["id", "version", "step"]);
    if (!isUpdateId(r.id)) fail("Not an update's id");
    const step = STEPS.find((one) => one === r.step);
    if (!step) fail("Not an update's step");
    running = { id: r.id, version: version(r.version), step };
  }
  return { installed: version(o.installed), running, last: o.last === null ? null : parseCloudnetUpdateResult(o.last) };
}
