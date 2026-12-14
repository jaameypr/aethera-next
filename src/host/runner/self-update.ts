import { randomBytes } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HostError } from "../errors";
import { isPinnedImage, printable } from "../protocol/messages";
import type { DockerClient } from "../local/docker-client";
import { HARDENING_ENV } from "../rules/hardening";
import { writeWhole } from "./state";
import { RUNNER_VERSION } from "./version";

/**
 * A runner replaces itself with a new image (design 6.13), without touching
 * a server's container.
 *
 * The panel orders `node.update` with its own runner image, pinned by digest.
 * The runner pulls it and starts a short-lived helper from it, which only
 * sees Docker's socket and the runner's state. The helper renames the old
 * runner's container out of the way, stops it, makes the new one under the
 * old name with the old one's settings (its mounts, its environment, its
 * restart policy, every network it was in with its names there: the runner
 * on the panel's own machine reaches the panel through the panel's network),
 * and starts it. Once the new runner opened a session with the panel it says
 * so in the state folder; the helper then removes the old container. If the
 * new runner stops, or does not reach the panel in time, the helper removes
 * it and starts the old one again, and writes down why: the runner says it
 * when the panel asks for its version.
 *
 * By hand on the node (install command `--update`) the same helper runs.
 */

/** What the helper is doing: the update the new runner confirms. */
export const UPDATE_FILE = "update.json";
/** Written by the new runner once the panel took its session: the update's nonce. */
export const UPDATE_OK_FILE = "update-ok";
/** How the last update ended. */
export const UPDATE_RESULT_FILE = "update-result.json";
export const HELPER_NAME = "aethera-runner-update";
const RUNNER_NAME = "aethera-runner";
const OLD_SUFFIX = "-old";
const SOCKET = "/var/run/docker.sock";
const TYPE_LABEL = "aethera.type";
/** Where an image says which runner it holds, before anything of it runs with Docker. */
const VERSION_NAME = `${HELPER_NAME}-version`;
const VERSION_WAIT_MS = 60_000;

export interface ContainerInfo {
  Id: string;
  Name: string;
  /** The id of the image it runs. */
  Image: string;
  Config: {
    Image: string;
    Hostname?: string;
    Env?: string[] | null;
    Cmd?: string[] | null;
    Labels?: Record<string, string> | null;
    User?: string;
  };
  HostConfig: Record<string, unknown> & { NetworkMode?: string };
  NetworkSettings?: { Networks?: Record<string, { Aliases?: string[] | null }> | null };
  Mounts?: { Type?: string; Name?: string; Source?: string; Destination: string }[];
  State?: { Running?: boolean; Restarting?: boolean; ExitCode?: number; Status?: string };
}

export interface ImageInfo {
  Id: string;
  RepoDigests?: string[] | null;
  Config?: { Env?: string[] | null; Labels?: Record<string, string> | null } | null;
}

/** What an update does with Docker; dockerForUpdate gives the real one. */
export interface UpdateDocker {
  inspect(container: string): Promise<ContainerInfo | null>;
  imageInfo(image: string): Promise<ImageInfo | null>;
  pull(image: string): Promise<void>;
  /** Makes a container; its id. */
  create(options: Record<string, unknown>): Promise<string>;
  start(id: string): Promise<void>;
  stop(id: string, seconds: number): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  remove(id: string): Promise<void>;
  connect(network: string, id: string, aliases: string[]): Promise<void>;
  /**
   * The runner version an image holds, as its own `version` command says it:
   * run with nothing (no network, no folder, no Docker, no privileges) and
   * removed again. Null when it says nothing a version could be read from.
   */
  versionOf(image: string): Promise<string | null>;
}

function refuse(message: string): never {
  throw new HostError("REFUSED", message);
}

/** The repository of an image reference: without its digest and tag. */
export function repositoryOf(reference: string): string {
  const withoutDigest = reference.split("@")[0];
  const slash = withoutDigest.lastIndexOf("/");
  const colon = withoutDigest.lastIndexOf(":");
  return colon > slash ? withoutDigest.slice(0, colon) : withoutDigest;
}

function digestOf(reference: string): string | null {
  return /@(sha256:[a-f0-9]{64})$/.exec(reference)?.[1] ?? null;
}

const VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,64}))?$/;
/** One part of a pre-release: a number without leading zeros, or letters, digits and dashes. */
const NUMERIC = /^(?:0|[1-9]\d*)$/;
const WORD = /^[0-9A-Za-z-]+$/;

/** Two numbers of any length, given as digits without leading zeros. */
function compareDigits(a: string, b: string): number {
  if (a.length !== b.length) return Math.sign(a.length - b.length);
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Two pre-releases as semver orders them: part by part, numbers as numbers
 * and below words, words by their characters, and a shorter list below a
 * longer one that starts the same. Null when either is not a pre-release.
 */
function comparePrerelease(a: string, b: string): number | null {
  const x = a.split(".");
  const y = b.split(".");
  const valid = (part: string) => WORD.test(part) && (!/^\d+$/.test(part) || NUMERIC.test(part));
  if (!x.every(valid) || !y.every(valid)) return null;
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = NUMERIC.test(x[i]);
    const q = NUMERIC.test(y[i]);
    if (p && q) {
      const d = compareDigits(x[i], y[i]);
      if (d !== 0) return d;
    } else if (p !== q) {
      return p ? -1 : 1;
    } else if (x[i] !== y[i]) {
      return x[i] < y[i] ? -1 : 1;
    }
  }
  return Math.sign(x.length - y.length);
}

/**
 * Compares two versions as semver does (major.minor.patch, a pre-release
 * below its release, pre-releases part by part); null when either is not
 * one. Build metadata (`+…`) is not taken.
 */
export function compareVersions(a: string, b: string): number | null {
  const x = VERSION.exec(a);
  const y = VERSION.exec(b);
  if (!x || !y) return null;
  if (x[4] !== undefined && comparePrerelease(x[4], x[4]) === null) return null;
  if (y[4] !== undefined && comparePrerelease(y[4], y[4]) === null) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return Math.sign(d);
  }
  if (x[4] === y[4]) return 0;
  if (x[4] === undefined) return 1;
  if (y[4] === undefined) return -1;
  return comparePrerelease(x[4], y[4]);
}

/** A pinned reference as Docker is given it: repository and digest, without a tag. */
function canonical(pinned: string): string {
  return `${repositoryOf(pinned)}@${digestOf(pinned)}`;
}

/** The image a container runs, pinned by digest; null when Docker does not know its digest. */
export function pinnedOf(container: ContainerInfo, image: ImageInfo | null): string | null {
  if (isPinnedImage(container.Config.Image)) return container.Config.Image;
  const repository = repositoryOf(container.Config.Image);
  const digest = image?.RepoDigests?.find((d) => repositoryOf(d) === repository && digestOf(d));
  return digest ? `${repository}@${digestOf(digest)}` : null;
}

/** The fields of the old container's host settings the new one gets: what the install command sets, and limits. */
const KEPT_HOST_CONFIG = [
  "Binds",
  "Mounts",
  "RestartPolicy",
  "LogConfig",
  "NetworkMode",
  "ExtraHosts",
  "Dns",
  "DnsOptions",
  "DnsSearch",
  "SecurityOpt",
  "CapAdd",
  "CapDrop",
  "GroupAdd",
  "Init",
  "Memory",
  "NanoCpus",
  "PidsLimit",
] as const;

/** Networks a container is in by Docker's choice, not by name. */
function namedNetwork(mode: string | undefined): string | null {
  if (!mode || mode === "default" || mode === "bridge" || mode === "host" || mode === "none") return null;
  if (mode.startsWith("container:")) return null;
  return mode;
}

/**
 * The new runner's container: the old one's settings on the new image. What
 * came with the old image (its environment, its labels) is left to the new
 * image; what the install command or the owner set is kept. A network other
 * than the first is joined before it starts, with its names there.
 */
export function nextRunnerConfig(
  old: ContainerInfo,
  oldImage: ImageInfo | null,
  image: string,
  name: string,
  change: { serverHardening?: boolean } = {},
): { create: Record<string, unknown>; connect: { network: string; aliases: string[] }[] } {
  const imageEnv = new Set(oldImage?.Config?.Env ?? []);
  const imageLabels = oldImage?.Config?.Labels ?? {};
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(old.Config.Labels ?? {})) {
    if (imageLabels[key] !== value) labels[key] = value;
  }
  labels[TYPE_LABEL] = "runner";

  const host: Record<string, unknown> = {};
  for (const key of KEPT_HOST_CONFIG) {
    const value = old.HostConfig[key];
    if (value !== undefined && value !== null) host[key] = value;
  }

  // Its own id and host name are names Docker gave the old container.
  const own = new Set([old.Id.slice(0, 12), old.Config.Hostname ?? ""]);
  const aliases = (list: string[] | null | undefined) => (list ?? []).filter((a) => a && !own.has(a));
  const mode = old.HostConfig.NetworkMode;
  // On the host's network, or another container's, it is in no network of its own.
  const shared = mode === "host" || mode === "none" || (mode ?? "").startsWith("container:");
  const primary = namedNetwork(mode);
  const networks = old.NetworkSettings?.Networks ?? {};
  // A network it was connected to later (`docker network connect`: the runner on the
  // panel's own machine reaches the panel in the panel's network) is joined again.
  const connect = !shared
    ? Object.entries(networks)
        .filter(([network]) => network !== primary && namedNetwork(network))
        .map(([network, settings]) => ({ network, aliases: aliases(settings.Aliases) }))
    : [];

  const create: Record<string, unknown> = {
    name,
    Image: image,
    Env: withHardening(
      (old.Config.Env ?? []).filter((e) => !imageEnv.has(e)),
      change.serverHardening,
    ),
    Labels: labels,
    HostConfig: host,
  };
  if (old.Config.Cmd?.length) create.Cmd = old.Config.Cmd;
  if (old.Config.User) create.User = old.Config.User;
  if (primary) {
    create.NetworkingConfig = { EndpointsConfig: { [primary]: { Aliases: aliases(networks[primary]?.Aliases) } } };
  }
  return { create, connect };
}

function containerName(info: ContainerInfo): string {
  return info.Name.replace(/^\//, "");
}

/** The runner's own container: the one of its host name, else the install command's name. */
async function ownContainer(docker: UpdateDocker, hostname: string): Promise<ContainerInfo | null> {
  for (const ref of [hostname, RUNNER_NAME]) {
    const info = await docker.inspect(ref).catch(() => null);
    if (info && info.Config.Labels?.[TYPE_LABEL] === "runner") return info;
  }
  return null;
}

/** A mount of the old container as a bind the helper takes. */
function bindOf(info: ContainerInfo, destination: string): string | null {
  const mount = info.Mounts?.find((m) => m.Destination === destination);
  if (!mount) return null;
  const source = mount.Type === "volume" && mount.Name ? mount.Name : mount.Source;
  return source ? `${source}:${destination}` : null;
}

/** The runner's side: what it runs, and the start of an update. */
export class RunnerUpdater {
  private self: Promise<string | null> | null = null;

  constructor(
    private readonly options: {
      docker: UpdateDocker;
      stateDir: string;
      hostname?: () => string;
      log?: (line: string) => void;
      /** The version of this runner; RUNNER_VERSION. */
      version?: string;
    },
  ) {}

  private hostname(): string {
    return (this.options.hostname ?? os.hostname)();
  }

  /** The image its container runs, pinned by digest; null when it cannot tell (not in a container). */
  selfImage(): Promise<string | null> {
    this.self ??= (async () => {
      const own = await ownContainer(this.options.docker, this.hostname());
      if (!own) return null;
      return pinnedOf(own, await this.options.docker.imageInfo(own.Image).catch(() => null));
    })().catch(() => null);
    return this.self;
  }

  async update(given: string): Promise<{ state: "current" | "updating" }> {
    const { docker, stateDir } = this.options;
    if (!isPinnedImage(given)) refuse("The runner is updated to an image pinned by digest only");
    const image = canonical(given);
    const own = await ownContainer(docker, this.hostname());
    if (!own) refuse("This runner does not find its own container: update it by hand (the install command with --update)");
    // A container started from an image's id names no repository to stay in.
    if (/^(?:sha256:)?[a-f0-9]{64}$/.test(own.Config.Image) || !repositoryOf(own.Config.Image)) {
      refuse("This runner's container names no image repository: update it by hand (the install command with --update)");
    }
    if (repositoryOf(image) !== repositoryOf(own.Config.Image)) {
      refuse(`The image is not of this runner's repository (${repositoryOf(own.Config.Image).slice(0, 200)})`);
    }
    const self = await this.selfImage();
    if (self && digestOf(self) === digestOf(image)) return { state: "current" };

    const helper = await docker.inspect(HELPER_NAME).catch(() => null);
    if (helper?.State?.Running) refuse("An update of this runner is under way");
    if (helper) await docker.remove(helper.Id);

    const socket = bindOf(own, SOCKET);
    const state = bindOf(own, stateDir);
    if (!socket || !state) refuse("This runner's container is not set up as the install command sets it up: update it by hand");

    await docker.pull(image);
    if (!(await docker.imageInfo(image))) refuse("The image was not there after it was pulled");
    // The panel only takes a runner forward: an older runner (with what it
    // lacks) is put back by hand on the node, if at all.
    const mine = this.options.version ?? RUNNER_VERSION;
    const theirs = (await docker.versionOf(image).catch(() => null)) ?? "";
    const order = compareVersions(theirs, mine);
    if (order === null) {
      refuse(
        `The image does not say which runner version it holds (${printable(theirs.slice(0, 64)) || "nothing"}): update this runner by hand (the install command with --update)`,
      );
    }
    if (order !== null && order < 0) {
      refuse(
        `The image holds runner ${theirs}, older than this runner (${mine}): the panel does not take a runner back; do it by hand on the node if you mean to`,
      );
    }
    // Its own image was answered above ("current"); another image of the
    // same version is another build of it, which a release never is.
    if (order === 0) {
      refuse(
        `The image holds runner ${theirs}, the same version as this runner (${mine}), but another build: a runner is updated to a newer version only; do it by hand on the node if you mean to`,
      );
    }
    // How the last update ended is not this one's: the panel would take it for this one's.
    await unlink(path.join(stateDir, UPDATE_RESULT_FILE)).catch(() => {});
    const id = await docker.create({
      name: HELPER_NAME,
      Image: image,
      Cmd: ["update-helper", "--container", own.Id, "--image", image],
      Labels: { [TYPE_LABEL]: "runner-update" },
      HostConfig: {
        AutoRemove: true,
        NetworkMode: "none",
        Binds: [state, socket],
        ...(own.HostConfig.LogConfig ? { LogConfig: own.HostConfig.LogConfig } : {}),
      },
    });
    await docker.start(id);
    this.options.log?.(`Updating this runner to ${image}: a helper replaces its container.`);
    return { state: "updating" };
  }
}

interface UpdatePlan {
  nonce: string;
  to: string;
  name: string;
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The runner opened a session with the panel: if an update to the image it
 * runs is under way, it says so to the helper.
 */
export async function confirmUpdate(stateDir: string, selfImage: string | null): Promise<void> {
  if (!selfImage) return;
  const plan = (await readJson(path.join(stateDir, UPDATE_FILE))) as Partial<UpdatePlan> | null;
  if (!plan || typeof plan.nonce !== "string" || typeof plan.to !== "string") return;
  if (!digestOf(plan.to) || digestOf(plan.to) !== digestOf(selfImage)) return;
  await writeWhole(stateDir, UPDATE_OK_FILE, plan.nonce);
}

/** How the last update failed, when it did: said to the panel with the runner's version. */
export async function lastUpdateFailure(stateDir: string): Promise<{ image: string; error: string } | null> {
  const result = (await readJson(path.join(stateDir, UPDATE_RESULT_FILE))) as
    | { to?: unknown; ok?: unknown; error?: unknown }
    | null;
  if (!result || result.ok !== false || !isPinnedImage(result.to)) return null;
  const error = typeof result.error === "string" ? printable(result.error).slice(0, 300) : "";
  return { image: result.to, error: error || "The update failed" };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The helper: replaces the runner's container `container` with one of
 * `image`. Returns the exit code: 0 when the new runner is up, 1 when the old
 * one runs again.
 */
/**
 * The runner's env with AETHERA_SERVER_HARDENING set as told (the install
 * command's --update --server-hardening / --no-server-hardening), or as it
 * was when not told.
 */
function withHardening(env: string[], on: boolean | undefined): string[] {
  if (on === undefined) return env;
  return [...env.filter((e) => !e.startsWith(`${HARDENING_ENV}=`)), `${HARDENING_ENV}=${on}`];
}

/**
 * The options of `update-helper`: --container, --image, and
 * --server-hardening on|off to change that setting of the runner with it.
 */
export function helperOptions(args: string[]): { container: string; image: string; serverHardening?: boolean } {
  const option = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const container = option("--container");
  const image = option("--image");
  if (!container || !image) throw new Error("update-helper needs --container <runner container> --image <image@sha256:…>");
  if (!args.includes("--server-hardening")) return { container, image };
  const hardening = option("--server-hardening");
  if (hardening !== "on" && hardening !== "off") throw new Error("--server-hardening is on or off");
  return { container, image, serverHardening: hardening === "on" };
}

export async function runUpdateHelper(options: {
  docker: UpdateDocker;
  stateDir: string;
  container: string;
  image: string;
  /** AETHERA_SERVER_HARDENING of the new runner; as the old one's when not given. */
  serverHardening?: boolean;
  /** Lets the runner's answer reach the panel before it is stopped. */
  startDelayMs?: number;
  /** How long the new runner has to reach the panel. */
  waitMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
}): Promise<number> {
  const { docker, stateDir } = options;
  const log = options.log ?? ((line: string) => console.log(`[aethera] ${line}`));
  if (!isPinnedImage(options.image)) throw new Error("The helper takes an image pinned by digest only");
  const image = canonical(options.image);
  await sleep(options.startDelayMs ?? 2_000);

  // The runner, or one an update stopped half-way (renamed, not running).
  let old = await docker.inspect(options.container);
  if (!old) old = await docker.inspect(`${options.container}${OLD_SUFFIX}`);
  if (!old || old.Config.Labels?.[TYPE_LABEL] !== "runner") {
    throw new Error(`There is no runner container "${options.container}"`);
  }
  const name = containerName(old).endsWith(OLD_SUFFIX)
    ? containerName(old).slice(0, -OLD_SUFFIX.length)
    : containerName(old);
  const oldImage = await docker.imageInfo(old.Image).catch(() => null);
  const next = nextRunnerConfig(old, oldImage, image, name, { serverHardening: options.serverHardening });
  const plan: UpdatePlan = { nonce: randomBytes(16).toString("base64url"), to: image, name };
  await unlink(path.join(stateDir, UPDATE_OK_FILE)).catch(() => {});
  await writeWhole(stateDir, UPDATE_FILE, JSON.stringify(plan));
  const result = async (ok: boolean, error?: string) => {
    await writeWhole(stateDir, UPDATE_RESULT_FILE, JSON.stringify({ to: image, ok, ...(error ? { error } : {}), at: new Date().toISOString() }));
    await unlink(path.join(stateDir, UPDATE_FILE)).catch(() => {});
    await unlink(path.join(stateDir, UPDATE_OK_FILE)).catch(() => {});
  };

  log(`Replacing the runner "${name}" (${old.Config.Image}) with ${image}.`);
  if (containerName(old) !== `${name}${OLD_SUFFIX}`) await docker.rename(old.Id, `${name}${OLD_SUFFIX}`);
  await docker.stop(old.Id, 30).catch(() => {});

  let newId: string | null = null;
  try {
    newId = await docker.create(next.create);
    for (const { network, aliases } of next.connect) await docker.connect(network, newId, aliases);
    await docker.start(newId);
    await waitForRunner(docker, stateDir, newId, plan.nonce, options.waitMs ?? 3 * 60_000, options.pollMs ?? 1_000);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    log(`The new runner did not come up (${why}): the old one is started again.`);
    // Each step on its own: the old runner must run again even when one fails.
    const problems: string[] = [];
    if (newId) {
      await docker.remove(newId).catch((e) => problems.push(`the new container could not be removed (${String(e)})`));
    }
    let named = name;
    await docker.rename(old.Id, name).catch((e) => {
      named = `${name}${OLD_SUFFIX}`;
      problems.push(`the old runner could not take its name back and runs as "${named}" (${String(e)})`);
    });
    await docker.start(old.Id).catch((e) => problems.push(`the old runner could not be started (${String(e)})`));
    if (problems.length > 0) {
      log(
        `Going back was not clean: ${problems.join("; ")}. On the node, as root, run the install command with --update to put the runner right.`,
      );
    }
    await result(false, problems.length > 0 ? `${why}; ${problems.join("; ")}` : why).catch((e) =>
      log(`How the update ended could not be written: ${String(e)}`),
    );
    return 1;
  }
  await docker.remove(old.Id).catch((err) => log(`The old runner's container is left: ${String(err)}`));
  await result(true);
  log(`The runner runs ${image}.`);
  return 0;
}

async function waitForRunner(
  docker: UpdateDocker,
  stateDir: string,
  id: string,
  nonce: string,
  waitMs: number,
  pollMs: number,
): Promise<void> {
  const until = Date.now() + waitMs;
  for (;;) {
    const ok = await readFile(path.join(stateDir, UPDATE_OK_FILE), "utf8").catch(() => null);
    if (ok === nonce) return;
    const info = await docker.inspect(id);
    if (!info?.State?.Running) {
      throw new Error(`The new runner stopped (exit code ${info?.State?.ExitCode ?? "unknown"})`);
    }
    if (Date.now() > until) throw new Error("The new runner did not reach the panel in time");
    await sleep(pollMs);
  }
}

/** The real Docker of the node, for an update. */
export function dockerForUpdate(docker: DockerClient, pull: (image: string) => Promise<void>): UpdateDocker {
  const notFound = (err: unknown) => (err as { statusCode?: number })?.statusCode === 404;
  return {
    async inspect(ref) {
      try {
        return (await docker.getContainer(ref).inspect()) as unknown as ContainerInfo;
      } catch (err) {
        if (notFound(err)) return null;
        throw err;
      }
    },
    async imageInfo(ref) {
      try {
        return (await docker.getImage(ref).inspect()) as unknown as ImageInfo;
      } catch (err) {
        if (notFound(err)) return null;
        throw err;
      }
    },
    pull,
    async create(options) {
      const container = await docker.createContainer(options as Parameters<DockerClient["createContainer"]>[0]);
      return container.id;
    },
    async start(id) {
      await docker.getContainer(id).start();
    },
    async stop(id, seconds) {
      try {
        await docker.getContainer(id).stop({ t: seconds });
      } catch (err) {
        // Stopped already.
        if ((err as { statusCode?: number })?.statusCode !== 304) throw err;
      }
    },
    async rename(id, name) {
      await docker.getContainer(id).rename({ name });
    },
    async remove(id) {
      await docker.getContainer(id).remove({ force: true });
    },
    async connect(network, id, aliases) {
      await docker.getNetwork(network).connect({ Container: id, EndpointConfig: { Aliases: aliases } });
    },
    async versionOf(image) {
      // With its anonymous volume (the image declares one): nothing is left.
      await docker
        .getContainer(VERSION_NAME)
        .remove({ force: true, v: true })
        .catch(() => {});
      const container = await docker.createContainer({
        name: VERSION_NAME,
        Image: image,
        Cmd: ["version"],
        // Not root: the command only prints its version.
        User: "65534:65534",
        Labels: { [TYPE_LABEL]: "runner-update" },
        HostConfig: {
          NetworkMode: "none",
          CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges:true"],
          ReadonlyRootfs: true,
          Memory: 256 * 1024 * 1024,
          PidsLimit: 32,
          // What it may write, and so what is read back, is small.
          LogConfig: { Type: "json-file", Config: { "max-size": "64k", "max-file": "1" } },
        },
      });
      try {
        await container.start();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), VERSION_WAIT_MS);
        });
        const ended = await Promise.race([container.wait(), late]).finally(() => clearTimeout(timer));
        if (!ended || (ended as { StatusCode?: number }).StatusCode !== 0) return null;
        const logs = (await container.logs({ stdout: true, stderr: false, follow: false, tail: 5 })) as unknown as Buffer;
        return versionInLogs(Buffer.from(logs));
      } finally {
        await container.remove({ force: true, v: true }).catch(() => {});
      }
    },
  };
}

/**
 * The first line a container wrote to its output, from Docker's log stream
 * (frames of an 8-byte header and their bytes, when it has no terminal);
 * null for anything that is not a short line.
 */
export function versionInLogs(logs: Buffer): string | null {
  let text = "";
  let at = 0;
  // Framed: [stream, 0, 0, 0, size (4 bytes, big-endian)] then the bytes.
  if (logs.length >= 8 && (logs[0] === 1 || logs[0] === 2) && logs[1] === 0 && logs[2] === 0 && logs[3] === 0) {
    while (at + 8 <= logs.length && text.length < 4096) {
      const stream = logs[at];
      const size = logs.readUInt32BE(at + 4);
      const body = logs.subarray(at + 8, at + 8 + size);
      if (stream === 1) text += body.toString("utf-8");
      at += 8 + size;
    }
  } else {
    text = logs.subarray(0, 4096).toString("utf-8");
  }
  const line = text.split("\n")[0].trim();
  return line.length > 0 && line.length <= 64 ? line : null;
}
