import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { writeWhole } from "../local/write-whole";
import { fail, list, object, whole } from "../protocol/check";
import { isCloudnetVersion, PORT_MIN } from "../protocol/cloudnet";
import { LOCAL_MEMORY_MIN_MB, localPortsProblem } from "../rules/local-node";

/**
 * What a CloudNet runner is told by its install, and nothing it can change
 * itself:
 *
 *   /etc/aethera-runner/cloudnet.json  root:root 0644, written last by the
 *                                      install: CloudNet's folder, its REST
 *                                      address, the pinned version, the
 *                                      ports (SSH's from `sshd -T`)
 *   <state>/cloudnet-rest.json         the runner's own, 0600: the REST user
 *                                      and password the install created
 *
 * Both are read whole, checked field by field, and refused in any other
 * shape; the config also when anyone but its owner may write it, or when
 * its owner is neither root nor the user reading it, so the runner cannot
 * change the ports the root helper reserves.
 */

export const CLOUDNET_CONFIG_PATH = "/etc/aethera-runner/cloudnet.json";
/** In the runner's state folder. */
export const REST_CREDENTIALS_FILE = "cloudnet-rest.json";

export interface CloudnetConfig {
  /** CloudNet's working folder (/opt/cloudnet). */
  cloudnetDir: string;
  /** CloudNet's REST API: exactly http://127.0.0.1:<restPort>. */
  restUrl: string;
  /** The CloudNet version the install pinned. */
  cloudnetVersion: string;
  /** The proxy's port: open over tcp from the install on, and fixed. */
  proxyPort: number;
  /** SSH's ports, as `sshd -T` said at the install: never opened, never closed. */
  sshPorts: number[];
  nodePort: number;
  restPort: number;
  wireguardPort: number;
  /** The first and last TCP port services are reached at from the network's other nodes; SERVICE_PORTS when it names none. */
  servicePorts?: [number, number];
  /** When the owner accepted Mojang's EULA at the install. */
  eulaAcceptedAt: string;
  /** Only on the panel's own machine (#64, --force-local): what CloudNet may use there. */
  local?: LocalConfig;
}

export interface LocalConfig {
  /** The ports CloudNet's services are kept to. */
  servicePorts: [from: number, to: number];
  /** The most memory all of CloudNet may take (its unit's MemoryMax). */
  memoryMaxMb: number;
  /** The address the panel's router reaches a proxy at: Docker's own bridge. Null where Docker has none. */
  proxyAddress: string | null;
}

const FIELDS = [
  "cloudnetDir",
  "restUrl",
  "cloudnetVersion",
  "proxyPort",
  "sshPorts",
  "nodePort",
  "restPort",
  "wireguardPort",
  "eulaAcceptedAt",
];
const SSH_PORTS_MAX = 16;
/** A plain absolute folder: segments of a plain charset, none of them "." or "..". */
const FOLDER = /^(\/[A-Za-z0-9_][A-Za-z0-9._-]*)+$/;
const FOLDER_MAX = 255;
/** UTC, to the second or the millisecond. */
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
/** Neither file is ever near this. */
const CONFIG_MAX_BYTES = 64 * 1024;
const CREDENTIALS_MAX_BYTES = 4 * 1024;
const REST_USER = /^[a-zA-Z0-9]{4,16}$/;
/** Printable ASCII without a space: typed into CloudNet's console as one word by the install. */
const REST_PASSWORD = /^[\x21-\x7e]{6,128}$/;

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?!$)|$)){4}$/;

function port(value: unknown, what: string): number {
  return whole(value, 1, 65535, what);
}

function parseLocal(v: unknown, proxyPort: number): LocalConfig {
  const o = object(v, ["servicePorts", "memoryMaxMb", "proxyAddress"]);
  const range = list(o.servicePorts, 2, "ports of a range").map((one) => port(one, "a service port"));
  if (range.length !== 2) fail("Not a range of ports");
  const servicePorts: [number, number] = [range[0], range[1]];
  const problem = localPortsProblem({ proxyPort, servicePorts });
  if (problem) fail(problem);
  if (o.proxyAddress !== null && (typeof o.proxyAddress !== "string" || !IPV4.test(o.proxyAddress))) {
    fail("Not the address of Docker's bridge");
  }
  return {
    servicePorts,
    memoryMaxMb: whole(o.memoryMaxMb, LOCAL_MEMORY_MIN_MB, Number.MAX_SAFE_INTEGER, "a memory limit"),
    proxyAddress: o.proxyAddress as string | null,
  };
}

export function parseCloudnetConfig(v: unknown): CloudnetConfig {
  const o = object(v, FIELDS, ["servicePorts", "local"]);
  if (typeof o.cloudnetDir !== "string" || o.cloudnetDir.length > FOLDER_MAX || !FOLDER.test(o.cloudnetDir)) {
    fail("Not CloudNet's folder");
  }
  if (o.cloudnetDir.split("/").some((segment) => segment === "." || segment === "..")) fail("Not CloudNet's folder");
  if (!isCloudnetVersion(o.cloudnetVersion)) fail("Not a CloudNet version");
  const proxyPort = port(o.proxyPort, "the proxy's port");
  const nodePort = port(o.nodePort, "CloudNet's node port");
  const restPort = port(o.restPort, "CloudNet's REST port");
  const wireguardPort = port(o.wireguardPort, "WireGuard's port");
  const sshPorts = list(o.sshPorts, SSH_PORTS_MAX, "SSH ports").map((one) => port(one, "an SSH port"));
  const local = o.local === undefined ? undefined : parseLocal(o.local, proxyPort);
  // A machine of CloudNet's own is reached over SSH only; the panel's may have no SSH server.
  if (sshPorts.length < 1 && !local) fail("No SSH port");
  // Each port has one purpose: a proxy on SSH's port, or two of CloudNet's on one, is no install's.
  const all = [...sshPorts, proxyPort, nodePort, restPort, wireguardPort];
  if (new Set(all).size !== all.length) fail("A port is named twice");
  if (local && all.some((one) => one >= local.servicePorts[0] && one <= local.servicePorts[1])) {
    fail("A port is one of the services' too");
  }
  if (o.restUrl !== `http://127.0.0.1:${restPort}`) fail("CloudNet's REST address is not http://127.0.0.1 at its REST port");
  if (typeof o.eulaAcceptedAt !== "string" || !UTC_TIME.test(o.eulaAcceptedAt)) fail("Not when the EULA was accepted");
  const accepted = new Date(o.eulaAcceptedAt);
  if (Number.isNaN(accepted.getTime()) || accepted.toISOString().slice(0, 19) !== o.eulaAcceptedAt.slice(0, 19)) {
    fail("Not when the EULA was accepted");
  }
  let servicePorts: [number, number] | undefined;
  if (o.servicePorts !== undefined) {
    const [from, to, more] = list(o.servicePorts, 2, "service ports").map((one) => whole(one, PORT_MIN, 65535, "a service's port"));
    if (from === undefined || to === undefined || more !== undefined || from > to) fail("Not the first and last port of services");
    servicePorts = [from, to];
  }
  // What a peer of a cluster may reach goes by the first, the panel's own rules by the second: one range.
  if (local) {
    servicePorts ??= local.servicePorts;
    if (servicePorts.some((one, i) => one !== local.servicePorts[i])) fail("The services' ports are named twice, and differ");
  }
  return {
    cloudnetDir: o.cloudnetDir,
    restUrl: o.restUrl,
    cloudnetVersion: o.cloudnetVersion,
    proxyPort,
    sshPorts,
    nodePort,
    restPort,
    wireguardPort,
    ...(servicePorts ? { servicePorts } : {}),
    eulaAcceptedAt: o.eulaAcceptedAt,
    ...(local ? { local } : {}),
  };
}

/**
 * The text of a file that is a plain file (never a link: the last part is
 * opened without following one), of at most `max` bytes, with its owner
 * and mode for the caller to check. The root helper reads its port book so.
 */
export async function readSmall(file: string, max: number): Promise<{ text: string; uid: number; mode: number }> {
  const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | noFollow);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new Error(`${file} is a link, not a file`);
    throw new Error(`${file} cannot be read (${code ?? "error"})`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${file} is not a plain file`);
    if (info.size > max) throw new Error(`${file} is larger than ${max} bytes`);
    const text = await handle.readFile("utf-8");
    if (Buffer.byteLength(text) > max) throw new Error(`${file} is larger than ${max} bytes`);
    return { text, uid: info.uid, mode: info.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

function json(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} is not JSON`);
  }
}

/** Owner and mode do not mean the same on Windows (a development machine): checked elsewhere only. */
const CHECKS_OWNERS = process.platform !== "win32";

/**
 * The config at `file`, by default AETHERA_CLOUDNET_CONFIG (for tests) or
 * CLOUDNET_CONFIG_PATH. Refused when it is not a plain file, when group or
 * others may write it, or when it belongs to neither root nor the user
 * reading it.
 */
export async function loadCloudnetConfig(file?: string): Promise<CloudnetConfig> {
  const where = file ?? (process.env.AETHERA_CLOUDNET_CONFIG || CLOUDNET_CONFIG_PATH);
  const { text, uid, mode } = await readSmall(where, CONFIG_MAX_BYTES);
  if (CHECKS_OWNERS) {
    if (mode & 0o022) throw new Error(`${where}: others than its owner may write it (mode ${mode.toString(8)})`);
    if (uid !== 0 && uid !== process.getuid?.()) throw new Error(`${where} belongs to neither root nor this user`);
  }
  try {
    return parseCloudnetConfig(json(text, where));
  } catch (err) {
    throw new Error(`${where} is not a CloudNet config: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Writes `version` as CloudNet's into the config at `file`, root's own record
 * of what is installed (an update, helper/cloudnet-update.ts). The rest stays.
 */
export async function saveCloudnetVersion(file: string, version: string): Promise<void> {
  const config = await loadCloudnetConfig(file);
  const next = parseCloudnetConfig({ ...config, cloudnetVersion: version });
  await writeWhole(path.dirname(file), path.basename(file), `${JSON.stringify(next)}\n`, { dir: 0o755, file: 0o644 });
}

/**
 * The REST user and password the install created, from the runner's state
 * folder: a plain file of this user's at mode 0600, exactly `user` (4 to 16
 * letters and digits) and `password` (6 to 128 printable characters, no
 * space). Root, updating CloudNet, reads it as the runner's (`owner`).
 */
export async function loadRestCredentials(
  stateDir: string,
  owner: number | undefined = process.getuid?.(),
): Promise<{ user: string; password: string }> {
  const file = path.join(stateDir, REST_CREDENTIALS_FILE);
  const { text, uid, mode } = await readSmall(file, CREDENTIALS_MAX_BYTES);
  if (CHECKS_OWNERS) {
    if (mode !== 0o600) throw new Error(`${file} must be mode 0600, not ${mode.toString(8).padStart(4, "0")}`);
    if (uid !== owner) throw new Error(`${file} does not belong to this user`);
  }
  let o: Record<string, unknown>;
  try {
    o = object(json(text, file), ["user", "password"]);
  } catch (err) {
    throw new Error(`${file} is not the REST credentials: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof o.user !== "string" || !REST_USER.test(o.user)) throw new Error(`${file} holds no REST user of 4 to 16 letters and digits`);
  if (typeof o.password !== "string" || !REST_PASSWORD.test(o.password)) {
    throw new Error(`${file} holds no REST password of 6 to 128 printable characters`);
  }
  return { user: o.user, password: o.password };
}
