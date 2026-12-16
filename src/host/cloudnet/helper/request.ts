import { fail, object, ProtocolError } from "../../protocol/check";
import { isCloudnetVersion, parsePortList, parsePortSpec, type PortList } from "../../protocol/cloudnet";
import { isUpdateId } from "../../protocol/cloudnet-releases";
import {
  parseClusterConfigSpec,
  parseClusterStatus,
  parsePeerNames,
  parseWireguardSpec,
  type ClusterConfigSpec,
  type ClusterStatus,
  type PeerName,
  type WireguardSpec,
} from "../../protocol/cluster";
import { isVersion } from "../../protocol/messages";

/**
 * What the CloudNet runner may ask of the root helper, one request per
 * connection, as one line of JSON, and what the helper answers, as one line
 * of JSON. The helper runs as root: it takes exactly these verbs and their
 * fields, and nothing it is sent ever names a path, a program or an argument
 * beyond a port number, tcp or udp, a version, an update's id, and what a
 * cluster is made of (protocol/cluster.ts: addresses, public keys, ids).
 *
 *   {"verb":"restart"}                              → {"ok":true,"state":"restarting"}
 *   {"verb":"ports"}                                → {"ok":true,"ports":<PortList>}
 *   {"verb":"openPort","port":<n>,"proto":"tcp"}    → {"ok":true,"ports":<PortList>}
 *   {"verb":"closePort","port":<n>,"proto":"udp"}   → {"ok":true,"ports":<PortList>}
 *   {"verb":"update","version":"1.5.0"}             → {"ok":true,"state":"updating"}
 *   {"verb":"updateCloudnet","id":"…","version":"4.0.0-RC17"}
 *                                                   → {"ok":true,"state":"updating"}
 *   {"verb":"cluster"}                              → {"ok":true,"cluster":<ClusterStatus>}
 *   {"verb":"wireguard",<WireguardSpec>}            → {"ok":true,"cluster":<ClusterStatus>}
 *   {"verb":"wireguardKeep","peers":[<PeerName>…]}  → {"ok":true,"cluster":<ClusterStatus>}
 *   {"verb":"wireguardOff"}                         → {"ok":true,"cluster":<ClusterStatus>}
 *   {"verb":"clusterConfig",<ClusterConfigSpec>}    → {"ok":true,"state":"restarting"} or "saved"
 *   {"verb":"clusterLocal"}                         → {"ok":true,"state":"restarting"} or "saved"
 *   {"verb":"stopCloudnet"}                         → {"ok":true,"state":"stopping"}
 *   anything refused or failed                      → {"ok":false,"code":"…","message":"…"}
 *
 * `update` replaces the runner with the build the runner put into its
 * folder `update` (UPDATE_FILES); the helper checks it itself (update.ts).
 * `updateCloudnet` takes CloudNet's files from the runner's folder
 * `cloudnet`, checked the same way, and starts the unit that puts them in
 * place (cloudnet-work.ts); its end is in a file, not in an answer.
 * The last seven are a cluster's (cluster.ts).
 *
 * Pure: the helper and the runner both read it.
 */

export type HelperRequest =
  | { verb: "restart" }
  | { verb: "ports" }
  | { verb: "openPort"; port: number; proto: "tcp" | "udp" }
  | { verb: "closePort"; port: number; proto: "tcp" | "udp" }
  | { verb: "update"; version: string }
  | { verb: "updateCloudnet"; id: string; version: string }
  | { verb: "cluster" }
  | ({ verb: "wireguard" } & WireguardSpec)
  | { verb: "wireguardKeep"; peers: PeerName[] }
  | { verb: "wireguardOff" }
  | ({ verb: "clusterConfig" } & ClusterConfigSpec)
  | { verb: "clusterLocal" }
  | { verb: "stopCloudnet" };

const HELPER_STATES = ["restarting", "updating", "saved", "stopping"] as const;
export type HelperState = (typeof HELPER_STATES)[number];

export type HelperAnswer =
  | { ok: true; ports?: PortList; cluster?: ClusterStatus; state?: HelperState }
  | { ok: false; code: string; message: string };

/** A request line, without its line break: at most this many bytes. */
export const HELPER_LINE_MAX = 4096;
/** An answer line: a port list is a few KiB at most. */
export const HELPER_ANSWER_MAX = 64 * 1024;
/** An error message in an answer: at most this many characters. */
export const ANSWER_MESSAGE_MAX = 1000;
/**
 * The most a helper runs for any verb but `update`: it ends itself then
 * (main.ts, limitHelper), since its unit allows as long as an update takes.
 * Reading the request (5 s), waiting for the port book's lock (10 s), `ufw
 * allow` and, when that fails, `ufw delete` (30 s each), and 15 s to spare.
 * A cluster's peers are up to thirty rules, at well under a second each; one
 * that is cut short is cleared up by the next (cluster.ts).
 * The runner holds its next request back until the connection of the one
 * before is closed, and never longer than this.
 */
export const HELPER_RUNTIME_MAX_MS = 90_000;
/**
 * The most an update runs: the helper unit's RuntimeMaxSec (300). Reading
 * the request, the copy, the runner's restart (30 s), its wait for a
 * session (120 s) and the restart of the runner before (30 s).
 */
export const HELPER_UPDATE_RUNTIME_MAX_MS = 300_000;
/**
 * The most an update has from the SIGTERM that stops its helper to its end:
 * the helper unit's TimeoutStopSec (90). The runner's restart that may be
 * under way (30 s; systemd ends that too), and, gone back, the restart of
 * the runner before (30 s).
 */
export const HELPER_STOP_MAX_MS = 90_000;
/**
 * The age from which an update's lock is one left behind: no helper is at
 * work that long, also not one its unit stops at the end of its time and
 * that goes back to the runner before.
 */
export const HELPER_UPDATE_LOCK_STALE_MS = HELPER_UPDATE_RUNTIME_MAX_MS + HELPER_STOP_MAX_MS;

/** The most the helper runs for `r`. */
export function helperRuntimeMaxMs(r: HelperRequest): number {
  return r.verb === "update" ? HELPER_UPDATE_RUNTIME_MAX_MS : HELPER_RUNTIME_MAX_MS;
}

/** What the runner puts into its folder `update` before it asks for the update. */
export const UPDATE_FILES = { manifest: "manifest", signature: "manifest.sig", binary: "aethera-runner" } as const;
/** A manifest is four lines, under 300 bytes. */
export const UPDATE_MANIFEST_MAX_BYTES = 1024;
/** The executable is about 150 MiB. */
export const UPDATE_BINARY_MAX_BYTES = 256 * 1024 * 1024;
const CODE = /^[A-Z][A-Z_]{0,63}$/;

function json(line: string, max: number): unknown {
  if (typeof line !== "string") fail("Not a line");
  if (Buffer.byteLength(line) > max) fail(`A line of more than ${max} bytes`);
  try {
    return JSON.parse(line);
  } catch {
    throw new ProtocolError("Not JSON");
  }
}

/** Every field of some verb; each verb then takes exactly its own. */
const REQUEST_FIELDS = ["port", "proto", "version", "id", "address", "range", "peers", "clusterId", "self", "nodes", "restart"];

/** The request in `line`: exactly one of the verbs, with exactly its fields. Throws a ProtocolError otherwise. */
export function parseHelperRequest(line: string): HelperRequest {
  const value = json(line, HELPER_LINE_MAX);
  const verb = object(value, ["verb"], REQUEST_FIELDS).verb;
  switch (verb) {
    case "restart":
    case "ports":
    case "cluster":
    case "wireguardOff":
    case "clusterLocal":
    case "stopCloudnet":
      object(value, ["verb"]);
      return { verb };
    case "openPort":
    case "closePort": {
      const o = object(value, ["verb", "port", "proto"]);
      return { verb, ...parsePortSpec({ port: o.port, proto: o.proto }) };
    }
    case "update": {
      const o = object(value, ["verb", "version"]);
      if (!isVersion(o.version)) fail("Not a version");
      return { verb, version: o.version };
    }
    case "updateCloudnet": {
      const o = object(value, ["verb", "id", "version"]);
      if (!isUpdateId(o.id)) fail("Not an update's id");
      if (!isCloudnetVersion(o.version)) fail("Not a CloudNet version");
      return { verb, id: o.id, version: o.version };
    }
    case "wireguard": {
      const { address, range, peers } = object(value, ["verb", "address", "range", "peers"]);
      return { verb, ...parseWireguardSpec({ address, range, peers }) };
    }
    case "wireguardKeep":
      return { verb, peers: parsePeerNames(object(value, ["verb", "peers"]).peers) };
    case "clusterConfig": {
      const { clusterId, self, nodes, restart } = object(value, ["verb", "clusterId", "self", "nodes", "restart"]);
      return { verb, ...parseClusterConfigSpec({ clusterId, self, nodes, restart }) };
    }
    default:
      fail("Not a verb the helper takes");
  }
}

/** The helper's answer in `line`, checked field by field. Throws a ProtocolError otherwise. */
export function parseHelperAnswer(line: string): HelperAnswer {
  const value = json(line, HELPER_ANSWER_MAX);
  const ok = object(value, ["ok"], ["ports", "cluster", "state", "code", "message"]).ok;
  if (ok === true) {
    const o = object(value, ["ok"], ["ports", "cluster", "state"]);
    const answer: HelperAnswer = { ok: true };
    if (o.ports !== undefined) answer.ports = parsePortList(o.ports);
    if (o.cluster !== undefined) answer.cluster = parseClusterStatus(o.cluster);
    if (o.state !== undefined) {
      if (!(HELPER_STATES as readonly unknown[]).includes(o.state)) fail("Not a state the helper answers");
      answer.state = o.state as HelperState;
    }
    return answer;
  }
  if (ok === false) {
    const o = object(value, ["ok", "code", "message"]);
    if (typeof o.code !== "string" || !CODE.test(o.code)) fail("Not an error code");
    if (typeof o.message !== "string" || o.message.length > ANSWER_MESSAGE_MAX) fail("Not an error message");
    return { ok: false, code: o.code, message: o.message };
  }
  fail("Not an answer of the helper");
}
