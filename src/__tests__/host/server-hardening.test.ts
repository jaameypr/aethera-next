import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { buildContainerConfig, mergePresetConfig, type ContainerConfig } from "@pruefertit/docker-orchestrator";

import { createLocalHost } from "@/host/local";
import { serverHardening, SERVER_CAPABILITIES, showsHardening } from "@/host/local/hardening";
import {
  AUTOPAUSE_HARDENED_TEXT,
  DEFAULT_PIDS_LIMIT,
  enablesAutopause,
  HARDENED_LABEL,
  pidsLimitStartWarning,
  readHardening,
  readPidsLimit,
  serverPidsLimit,
} from "@/host/rules/hardening";
import { guardHost } from "@/host/guard";
import { generateKeyPair } from "@/host/protocol/keys";
import { ORDER_RESULTS, signOrder } from "@/host/protocol/messages";
import { OrderHandler } from "@/host/runner/orders";
import { StateStore, saveState, type RunnerState } from "@/host/runner/state";

// AETHERA_SERVER_HARDENING: a server's container is created with
// no-new-privileges and only the capabilities the itzg image needs. Unset it
// is off (an installation from before it was the default keeps what it had;
// the installers write it out). Off, the container is created exactly as
// before, on the panel's machine and on a node (where the runner reads the
// setting from its own environment).
//
// The image's autopause (ENABLE_AUTOPAUSE) cannot work in a hardened
// container: its knockd needs NET_RAW from a file capability, which
// no-new-privileges refuses. A hardened host refuses to make such a container,
// whichever way the key comes: the spec's env, or the image's own.
//
// A hardened container also has a limit on its processes and threads
// (AETHERA_SERVER_PIDS_LIMIT, 4096 unless set), so a fork bomb in a plugin
// cannot use up the host's: high enough for a large modpack.

const SERVER = { id: "65f000000000000000000001", projectKey: "proj", identifier: "mc" };
const CID = "c".repeat(64);
const NODE = "65f0000000000000000000a1";
const SESSION = "session-1";
const panel = generateKeyPair();

/** The minecraft preset as the host's Docker client registers it (docker-client.ts). */
const PRESET: Partial<ContainerConfig> = {
  image: "itzg/minecraft-server",
  tag: "stable",
  env: { EULA: "TRUE", TYPE: "VANILLA" },
  mounts: [],
  labels: { "aethera.type": "minecraft" },
};

/** What the panel sends for a server (deployConfigFromDoc, less name and mount). */
const SPEC = {
  preset: "minecraft",
  image: "itzg/minecraft-server",
  tag: "java21",
  env: { EULA: "TRUE", TYPE: "PAPER", VERSION: "1.21.4", MEMORY: "4096M" },
  ports: [
    { container: 25565, host: 25565, protocol: "tcp" as const },
    { container: 25575, host: 25575, protocol: "tcp" as const },
  ],
  labels: { "aethera.config": "83177c483ccc1ec2" },
  restartPolicy: "unless-stopped",
  resources: { memory: { limit: "5120m" } },
  stopTimeout: 70,
  interactive: true,
};

/** The env of the real image (its Dockerfile's ENV), by the reference a deploy makes of SPEC. */
const ITZG_ENV = ["PATH=/usr/local/bin:/usr/bin", "TYPE=VANILLA", "VERSION=LATEST", "EULA=", "UID=1000", "GID=1000"];

/** The Docker host settings a server's container has always been created with, for SPEC. */
function hostConfigBefore(dataDir: string) {
  return {
    PortBindings: {
      "25565/tcp": [{ HostPort: "25565" }],
      "25575/tcp": [{ HostPort: "25575" }],
    },
    Binds: [`${dataDir}/proj-mc:/data`],
    Mounts: undefined,
    RestartPolicy: { Name: "unless-stopped" },
    StopTimeout: 70,
    Dns: undefined,
    Tmpfs: undefined,
    Memory: 5120 * 1024 * 1024,
  };
}

const HARDENED = {
  CapDrop: ["ALL"],
  CapAdd: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"],
  SecurityOpt: ["no-new-privileges"],
  PidsLimit: 4096,
};

/** Every value the image takes as true (its isTrue), in the cases a user may write. */
const AUTOPAUSE_ON = ["TRUE", "true", "True", "yes", "YES", "on", "On", "1", " true ", "TRUE\n"];
/** Values the image takes as false, or not as true. */
const AUTOPAUSE_OFF = ["FALSE", "false", "no", "off", "0", "", "2", "truee", "enabled"];

/**
 * A local host on a stand-in for Docker. Its orchestrator does what the real
 * one does with a configuration before it asks Docker: merges the preset and
 * builds Docker's create options, which are kept. Its images: the env each
 * has, by reference; one not there is pulled (then it has `pulledEnv`).
 */
function localHost(
  dataDir: string,
  images: Record<string, string[]> = { "itzg/minecraft-server:java21": ITZG_ENV },
  pulledEnv: string[] = ITZG_ENV,
) {
  const created: { HostConfig?: Record<string, unknown>; Labels?: Record<string, string> }[] = [];
  const handed: Record<string, unknown>[] = [];
  const pulled: string[] = [];
  const orchestrator = {
    deploy: vi.fn(async (config: ContainerConfig) => {
      handed.push(config as unknown as Record<string, unknown>);
      const { preset: _preset, ...rest } = config;
      created.push(buildContainerConfig(mergePresetConfig(PRESET, rest) as ContainerConfig).config as never);
      return { containerId: CID, status: "running", name: "x", ports: [] };
    }),
    destroy: vi.fn(),
    attach: { send: vi.fn() },
  };
  const docker = {
    getContainer: vi.fn(),
    listContainers: vi.fn(),
    ping: vi.fn(),
    // Docker's own info: a daemon with the pids controller, unless a test says otherwise.
    info: vi.fn(async (): Promise<Record<string, unknown>> => ({ PidsLimit: true })),
    getImage: vi.fn((ref: string) => ({
      inspect: async () => {
        if (!images[ref]) throw Object.assign(new Error(`No such image: ${ref}`), { statusCode: 404 });
        return { Config: { Env: images[ref] } };
      },
    })),
    pull: vi.fn(async (ref: string) => {
      pulled.push(ref);
      images[ref] = pulledEnv;
      return "stream";
    }),
    modem: { followProgress: (_stream: unknown, done: (err: Error | null) => void) => done(null) },
  };
  const storage = {
    getDataDir: vi.fn(() => dataDir),
    getBackupDir: vi.fn(() => "/srv/aethera/backups"),
    getUploadDir: vi.fn(() => "/srv/aethera/uploads"),
    getServerDataPath: vi.fn((p: string, i: string) => `${dataDir}/${p}-${i}`),
    resolveServerDataPath: vi.fn(async (p: string, i: string) => `${dataDir}/${p}-${i}`),
    ensureServerDir: vi.fn().mockResolvedValue(undefined),
    deleteServerDir: vi.fn().mockResolvedValue(undefined),
    getServerDirSize: vi.fn().mockResolvedValue(4096),
  };
  const host = createLocalHost({
    docker: {
      getDockerClient: vi.fn(async () => docker) as never,
      getOrchestrator: vi.fn(async () => orchestrator) as never,
    },
    storage,
    portProbe: { image: async () => null },
  });
  return { host, docker, orchestrator, created, handed, storage, pulled };
}

let stateDir: string;
let savedSetting: string | undefined;
let savedPids: string | undefined;

beforeEach(async () => {
  savedSetting = process.env.AETHERA_SERVER_HARDENING;
  savedPids = process.env.AETHERA_SERVER_PIDS_LIMIT;
  delete process.env.AETHERA_SERVER_HARDENING;
  delete process.env.AETHERA_SERVER_PIDS_LIMIT;
  stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-hardening-"));
});

afterEach(async () => {
  if (savedSetting === undefined) delete process.env.AETHERA_SERVER_HARDENING;
  else process.env.AETHERA_SERVER_HARDENING = savedSetting;
  if (savedPids === undefined) delete process.env.AETHERA_SERVER_PIDS_LIMIT;
  else process.env.AETHERA_SERVER_PIDS_LIMIT = savedPids;
  await rm(stateDir, { recursive: true, force: true });
});

describe("the setting", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["  ", false],
    ["false", false],
    ["FALSE", false],
    ["0", false],
    ["no", false],
    ["off", false],
    ["OFF", false],
    ["disabled", false],
    ["true", true],
    ["TRUE", true],
    [" true ", true],
    ["1", true],
    ["on", true],
    ["yes", true],
    ["enabled", true],
    // A word it does not know: on, so a typo cannot turn it off.
    ["ture", true],
    ["2", true],
  ])("AETHERA_SERVER_HARDENING=%j is %s", (value, on) => {
    expect(serverHardening(value === undefined ? {} : { AETHERA_SERVER_HARDENING: value })).toBe(on);
  });

  it("says when it does not know the word it was given", () => {
    expect(readHardening("ture")).toEqual({ on: true, known: false });
    expect(readHardening("off")).toEqual({ on: false, known: true });
    expect(readHardening(undefined)).toEqual({ on: false, known: true });
  });

  it("is read from the environment of the program", () => {
    expect(serverHardening()).toBe(false);
    process.env.AETHERA_SERVER_HARDENING = "true";
    expect(serverHardening()).toBe(true);
    process.env.AETHERA_SERVER_HARDENING = "off";
    expect(serverHardening()).toBe(false);
  });

  it("keeps the capabilities the itzg image needs, and no others", () => {
    expect([...SERVER_CAPABILITIES]).toEqual(["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"]);
  });
});

describe("the pids limit of a hardened container", () => {
  it.each([
    [undefined, 4096, true],
    ["", 4096, true],
    ["  ", 4096, true],
    ["8192", 8192, true],
    [" 2048 ", 2048, true],
    ["256", 256, true],
    ["4194304", 4194304, true],
    // Not a whole number it takes: the default, never no limit.
    ["255", 4096, false],
    ["0", 4096, false],
    ["-1", 4096, false],
    ["4194305", 4096, false],
    ["1e4", 4096, false],
    ["4096.5", 4096, false],
    ["0x1000", 4096, false],
    ["unlimited", 4096, false],
  ])("AETHERA_SERVER_PIDS_LIMIT=%j is %d", (value, limit, known) => {
    expect(readPidsLimit(value)).toEqual({ limit, known });
    expect(serverPidsLimit(value === undefined ? {} : { AETHERA_SERVER_PIDS_LIMIT: value })).toBe(limit);
  });

  it("is 4096 unless set: room for a large modpack's threads", () => {
    expect(DEFAULT_PIDS_LIMIT).toBe(4096);
  });

  it("is warned of at start when it is set to something it does not take", () => {
    expect(pidsLimitStartWarning(undefined)).toBeNull();
    expect(pidsLimitStartWarning("8192")).toBeNull();
    expect(pidsLimitStartWarning("lots")).toMatch(/AETHERA_SERVER_PIDS_LIMIT=lots .*4096/);
  });

  it("is the host's own setting", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    process.env.AETHERA_SERVER_PIDS_LIMIT = "8192";
    const { host, created } = localHost("/data/run");
    await host.containers.deploy(SERVER, SPEC);
    expect(created[0].HostConfig).toEqual({ ...hostConfigBefore("/data/run"), ...HARDENED, PidsLimit: 8192 });
  });

  it("is the default for a setting it does not take", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    process.env.AETHERA_SERVER_PIDS_LIMIT = "unlimited";
    const { host, created } = localHost("/data/run");
    await host.containers.deploy(SERVER, SPEC);
    expect(created[0].HostConfig?.PidsLimit).toBe(4096);
  });

  it("is not set while hardening is off: the container is made as before", async () => {
    process.env.AETHERA_SERVER_PIDS_LIMIT = "8192";
    const { host, created } = localHost("/data/run");
    await host.containers.deploy(SERVER, SPEC);
    expect(created[0].HostConfig).toEqual(hostConfigBefore("/data/run"));
  });

  it("is the host's alone: a spec's own is replaced, or dropped while hardening is off", async () => {
    const spec = { ...SPEC, resources: { ...SPEC.resources, pids: { limit: 1_000_000 } } };
    const off = localHost("/data/run");
    await off.host.containers.deploy(SERVER, spec);
    expect(off.created[0].HostConfig).not.toHaveProperty("PidsLimit");

    process.env.AETHERA_SERVER_HARDENING = "true";
    const on = localHost("/data/run");
    await on.host.containers.deploy(SERVER, spec);
    expect(on.created[0].HostConfig?.PidsLimit).toBe(4096);
  });
});

describe("whether an env turns the image's autopause on", () => {
  it.each(AUTOPAUSE_ON)("ENABLE_AUTOPAUSE=%j does", (value) => {
    expect(enablesAutopause({ ENABLE_AUTOPAUSE: value })).toBe(true);
    expect(enablesAutopause([`ENABLE_AUTOPAUSE=${value}`])).toBe(true);
    expect(enablesAutopause(new Map([["ENABLE_AUTOPAUSE", value]]) as never)).toBe(true);
  });

  it.each(AUTOPAUSE_OFF)("ENABLE_AUTOPAUSE=%j does not", (value) => {
    expect(enablesAutopause({ ENABLE_AUTOPAUSE: value })).toBe(false);
    expect(enablesAutopause([`ENABLE_AUTOPAUSE=${value}`])).toBe(false);
  });

  it("reads the key as env does: case-sensitively, the last one of a list", () => {
    expect(enablesAutopause({ enable_autopause: "true" })).toBe(false);
    expect(enablesAutopause({ ENABLE_AUTOPAUSE_X: "true" })).toBe(false);
    expect(enablesAutopause(["ENABLE_AUTOPAUSE=true", "ENABLE_AUTOPAUSE=false"])).toBe(false);
    expect(enablesAutopause(["ENABLE_AUTOPAUSE=false", "ENABLE_AUTOPAUSE=true"])).toBe(true);
    expect(enablesAutopause(["X_ENABLE_AUTOPAUSE=true"])).toBe(false);
    expect(enablesAutopause({})).toBe(false);
    expect(enablesAutopause(null)).toBe(false);
    expect(enablesAutopause(undefined)).toBe(false);
  });
});

describe("a server's container on the panel's machine", () => {
  it("is created exactly as before while the setting is off", async () => {
    const { host, created, handed } = localHost("/data/run");
    await host.containers.deploy(SERVER, SPEC);

    expect(handed[0]).not.toHaveProperty("security");
    expect(handed[0]).not.toHaveProperty("securityProfile");
    expect(created[0].HostConfig).toEqual(hostConfigBefore("/data/run"));
    expect(created[0].Labels).not.toHaveProperty(HARDENED_LABEL);
  });

  it.each(["false", "0", "", "off", "no"])("is created exactly as before with the setting %j", async (value) => {
    process.env.AETHERA_SERVER_HARDENING = value;
    const { host, created } = localHost("/data/run");
    await host.containers.deploy(SERVER, SPEC);
    expect(created[0].HostConfig).toEqual(hostConfigBefore("/data/run"));
  });

  it.each(["true", "1", "on", "yes"])("drops every capability but the server's, and new privileges, with the setting %j", async (value) => {
    process.env.AETHERA_SERVER_HARDENING = value;
    const { host, created } = localHost("/data/run");
    await host.containers.deploy(SERVER, SPEC);

    expect(created[0].HostConfig).toEqual({ ...hostConfigBefore("/data/run"), ...HARDENED });
    expect(created[0].HostConfig).not.toHaveProperty("Privileged");
  });

  it("changes nothing else of the container but its label and its pids limit: name, mount, environment, memory", async () => {
    const off = localHost("/data/run");
    await off.host.containers.deploy(SERVER, SPEC);
    process.env.AETHERA_SERVER_HARDENING = "true";
    const on = localHost("/data/run");
    await on.host.containers.deploy(SERVER, SPEC);

    const { security, labels: labelsOn, resources: resourcesOn, ...rest } = on.handed[0];
    const { labels: labelsOff, resources: resourcesOff, ...restOff } = off.handed[0];
    expect(security).toBeDefined();
    expect(rest).toEqual(restOff);
    expect(resourcesOff).toEqual(SPEC.resources);
    expect(resourcesOn).toEqual({ ...SPEC.resources, pids: { limit: 4096 } });
    expect(labelsOn).toEqual({ ...(labelsOff as Record<string, string>), [HARDENED_LABEL]: "true" });
    const { HostConfig: hostOn, Labels: createdLabelsOn, ...createdOn } = on.created[0];
    const { HostConfig: hostOff, Labels: createdLabelsOff, ...createdOff } = off.created[0];
    expect(createdOn).toEqual(createdOff);
    expect(hostOn).toEqual({ ...hostOff, ...HARDENED });
    expect(createdLabelsOn).toEqual({ ...createdLabelsOff, [HARDENED_LABEL]: "true" });
  });

  it("carries the hardened label only when the host made it hardened: a spec cannot give it", async () => {
    const spec = { ...SPEC, labels: { ...SPEC.labels, [HARDENED_LABEL]: "true" } };
    const off = localHost("/data/run");
    await off.host.containers.deploy(SERVER, spec);
    expect(off.created[0].Labels).not.toHaveProperty(HARDENED_LABEL);

    process.env.AETHERA_SERVER_HARDENING = "true";
    const on = localHost("/data/run");
    await on.host.containers.deploy(SERVER, { ...SPEC, labels: { ...SPEC.labels, [HARDENED_LABEL]: "no" } });
    expect(on.created[0].Labels?.[HARDENED_LABEL]).toBe("true");
  });

  it.each(AUTOPAUSE_ON)("is refused hardened with ENABLE_AUTOPAUSE=%j in its env, before anything is made", async (value) => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const { host, orchestrator, storage } = localHost("/data/run");
    const spec = { ...SPEC, env: { ...SPEC.env, ENABLE_AUTOPAUSE: value } };

    await expect(host.containers.deploy(SERVER, spec)).rejects.toMatchObject({
      code: "REFUSED",
      message: AUTOPAUSE_HARDENED_TEXT,
    });
    expect(orchestrator.deploy).not.toHaveBeenCalled();
    expect(storage.ensureServerDir).not.toHaveBeenCalled();
  });

  it.each(AUTOPAUSE_OFF)("is made hardened with ENABLE_AUTOPAUSE=%j", async (value) => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const { host, created } = localHost("/data/run");
    await host.containers.deploy(SERVER, { ...SPEC, env: { ...SPEC.env, ENABLE_AUTOPAUSE: value } });
    expect(created[0].HostConfig).toEqual({ ...hostConfigBefore("/data/run"), ...HARDENED });
  });

  it("is made as before with ENABLE_AUTOPAUSE while the setting is off: autopause works there", async () => {
    const { host, created } = localHost("/data/run");
    await host.containers.deploy(SERVER, { ...SPEC, env: { ...SPEC.env, ENABLE_AUTOPAUSE: "TRUE" } });
    expect(created[0].HostConfig).toEqual(hostConfigBefore("/data/run"));
  });

  it("is refused hardened when the image itself turns autopause on", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const { host, orchestrator } = localHost("/data/run", {
      "itzg/minecraft-server:java21": [...ITZG_ENV, "ENABLE_AUTOPAUSE=true"],
    });
    await expect(host.containers.deploy(SERVER, SPEC)).rejects.toMatchObject({
      code: "REFUSED",
      message: AUTOPAUSE_HARDENED_TEXT,
    });
    expect(orchestrator.deploy).not.toHaveBeenCalled();
  });

  it("takes the server's own ENABLE_AUTOPAUSE=false over the image's true, as the container would", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const { host, created } = localHost("/data/run", {
      "itzg/minecraft-server:java21": [...ITZG_ENV, "ENABLE_AUTOPAUSE=true"],
    });
    await host.containers.deploy(SERVER, { ...SPEC, env: { ...SPEC.env, ENABLE_AUTOPAUSE: "false" } });
    expect(created[0].HostConfig).toEqual({ ...hostConfigBefore("/data/run"), ...HARDENED });
  });

  it("pulls an image that is not there before it reads its env, and refuses one that turns autopause on", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const fine = localHost("/data/run", {});
    await fine.host.containers.deploy(SERVER, SPEC);
    expect(fine.pulled).toEqual(["itzg/minecraft-server:java21"]);
    expect(fine.orchestrator.deploy).toHaveBeenCalledTimes(1);

    const paused = localHost("/data/run", {}, [...ITZG_ENV, "ENABLE_AUTOPAUSE=on"]);
    await expect(paused.host.containers.deploy(SERVER, SPEC)).rejects.toMatchObject({ message: AUTOPAUSE_HARDENED_TEXT });
    expect(paused.orchestrator.deploy).not.toHaveBeenCalled();
  });

  it("does not look at the image while the setting is off", async () => {
    const { host, pulled, orchestrator } = localHost("/data/run", {});
    await host.containers.deploy(SERVER, SPEC);
    expect(pulled).toEqual([]);
    expect(orchestrator.deploy).toHaveBeenCalledTimes(1);
  });
});

/**
 * What Docker's inspect gives for a container Docker made from `made` (its
 * create options), with the image's own labels merged in as Docker merges
 * them: the container's own win.
 */
function inspectOf(made: { Labels?: Record<string, string>; HostConfig?: Record<string, unknown> }, imageLabels: Record<string, string> = {}) {
  return {
    State: { Running: true, ExitCode: 0, OOMKilled: false, Status: "running", StartedAt: "2026-12-14T10:00:00Z" },
    Config: { Labels: { ...imageLabels, ...(made.Labels ?? {}) } },
    HostConfig: made.HostConfig ?? {},
  };
}

/** The create options of SPEC's container on a host whose setting is `hardening`. */
async function madeWith(hardening: string | undefined) {
  if (hardening === undefined) delete process.env.AETHERA_SERVER_HARDENING;
  else process.env.AETHERA_SERVER_HARDENING = hardening;
  const { host, created } = localHost("/data/run");
  await host.containers.deploy(SERVER, SPEC);
  delete process.env.AETHERA_SERVER_HARDENING;
  return created[0];
}

// Docker merges an image's labels into its container's, so an image can carry
// aethera.hardened as well. A host says a container is hardened only where its
// own settings show it: those hardening gives it (#118 review I1).
describe("the hardened label a host reports", () => {
  async function reported(inspection: ReturnType<typeof inspectOf>, dockerLimitsPids = true) {
    const { host, docker } = localHost("/data/run");
    docker.getContainer.mockReturnValue({ inspect: async () => inspection });
    docker.info.mockResolvedValue({ PidsLimit: dockerLimitsPids });
    return (await host.containers.inspect(CID))!.labels;
  }

  /** A container made hardened on a Docker without the pids controller: Docker discarded its limit. */
  async function madeWithoutPidsController() {
    const made = await madeWith("true");
    return { ...made, HostConfig: { ...made.HostConfig, PidsLimit: null } };
  }

  it("is there for a container made hardened, its other labels as they are", async () => {
    const made = await madeWith("true");
    const labels = await reported(inspectOf(made, { maintainer: "itzg" }));
    expect(labels[HARDENED_LABEL]).toBe("true");
    expect(labels).toEqual({ ...made.Labels, maintainer: "itzg" });
  });

  it("is not there when an image of a container made without hardening carries it", async () => {
    const made = await madeWith(undefined);
    expect(made.Labels).not.toHaveProperty(HARDENED_LABEL);
    const labels = await reported(inspectOf(made, { [HARDENED_LABEL]: "true", maintainer: "itzg" }));
    expect(labels).not.toHaveProperty(HARDENED_LABEL);
    expect(labels).toEqual({ ...made.Labels, maintainer: "itzg" });
  });

  it.each([
    ["without a pids limit (made before it had one)", { PidsLimit: undefined }],
    ["with a pids limit of 0 (none)", { PidsLimit: 0 }],
    ["with a pids limit of -1 (none)", { PidsLimit: -1 }],
    ["with its capabilities not dropped", { CapDrop: undefined }],
    ["with only some capabilities dropped", { CapDrop: ["NET_RAW"] }],
    ["with a capability more than the server's", { CapAdd: [...SERVER_CAPABILITIES, "SYS_ADMIN"] }],
    ["without no-new-privileges", { SecurityOpt: undefined }],
    ["with no-new-privileges turned off", { SecurityOpt: ["no-new-privileges:false"] }],
    ["privileged", { Privileged: true }],
  ])("is not there for a container labeled hardened %s", async (_how, change) => {
    const made = await madeWith("true");
    const labels = await reported(inspectOf({ ...made, HostConfig: { ...made.HostConfig, ...change } }));
    expect(labels).not.toHaveProperty(HARDENED_LABEL);
  });

  it("is there however Docker spells the settings back", async () => {
    const made = await madeWith("true");
    const spelled = {
      ...made.HostConfig,
      CapDrop: ["CAP_ALL"],
      CapAdd: SERVER_CAPABILITIES.map((cap) => `CAP_${cap}`),
      SecurityOpt: ["label=disable", "no-new-privileges:true"],
      PidsLimit: 256,
    };
    expect((await reported(inspectOf({ ...made, HostConfig: spelled })))[HARDENED_LABEL]).toBe("true");
  });

  it("is told by the very settings a hardened container is made with", async () => {
    const made = await madeWith("true");
    for (const dockerLimitsPids of [true, false]) {
      expect(showsHardening(made.HostConfig, dockerLimitsPids)).toBe(true);
      expect(showsHardening((await madeWith(undefined)).HostConfig, dockerLimitsPids)).toBe(false);
      expect(showsHardening(undefined, dockerLimitsPids)).toBe(false);
    }
  });

  // A Docker without the pids controller discards the limit when it makes the
  // container, and says only "PIDs limit discarded" (#118 review round 2, M1).
  it.each([
    [false, "there, as made hardened", "true"],
    [true, "not there: made before it had a limit", undefined],
  ])("is, for a container without a pids limit on a Docker whose info says PidsLimit: %s, %s", async (pids, _how, label) => {
    const labels = await reported(inspectOf(await madeWithoutPidsController()), pids);
    expect(labels[HARDENED_LABEL]).toBe(label);
  });

  it("is not there on a Docker without the pids controller for a container its other settings do not show hardened", async () => {
    const made = await madeWithoutPidsController();
    for (const change of [{ SecurityOpt: undefined }, { CapDrop: undefined }, { Privileged: true }]) {
      expect(await reported(inspectOf({ ...made, HostConfig: { ...made.HostConfig, ...change } }), false)).not.toHaveProperty(
        HARDENED_LABEL,
      );
    }
    const unhardened = await madeWith(undefined);
    expect(await reported(inspectOf(unhardened, { [HARDENED_LABEL]: "true" }), false)).not.toHaveProperty(HARDENED_LABEL);
  });

  it("asks Docker's info once per host, again after an ask that failed, and reads a failed one strictly", async () => {
    const made = await madeWithoutPidsController();
    const { host, docker } = localHost("/data/run");
    docker.getContainer.mockReturnValue({ inspect: async () => inspectOf(made) });
    docker.info.mockRejectedValueOnce(new Error("Docker does not answer"));
    expect((await host.containers.inspect(CID))!.labels).not.toHaveProperty(HARDENED_LABEL);
    docker.info.mockResolvedValue({ PidsLimit: false });
    expect((await host.containers.inspect(CID))!.labels[HARDENED_LABEL]).toBe("true");
    expect((await host.containers.inspect(CID))!.labels[HARDENED_LABEL]).toBe("true");
    expect(docker.info).toHaveBeenCalledTimes(2);
  });

  it("does not ask Docker's info for a container without the label", async () => {
    const { host, docker } = localHost("/data/run");
    docker.getContainer.mockReturnValue({ inspect: async () => inspectOf(SPEC_MADE_PLAIN) });
    await host.containers.inspect(CID);
    expect(docker.info).not.toHaveBeenCalled();
  });
});

/** A container's create options without any label of hardening. */
const SPEC_MADE_PLAIN = { Labels: { "aethera.type": "minecraft" }, HostConfig: {} };

describe("a hardened container made on a Docker without the pids controller", () => {
  let warn: { mock: { calls: unknown[][] }; mockRestore: () => void };
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  const discarded = () => warn.mock.calls.filter((call) => /PIDs limit discarded/.test(String(call[0])));

  it("is made, and the limit Docker discarded is said in the log", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const { host, docker, orchestrator } = localHost("/data/run");
    docker.info.mockResolvedValue({ PidsLimit: false });
    await host.containers.deploy(SERVER, SPEC);
    expect(orchestrator.deploy).toHaveBeenCalledTimes(1);
    expect(discarded()).toHaveLength(1);
    expect(String(discarded()[0][0])).toContain(`${SERVER.projectKey}/${SERVER.identifier}`);
    expect(String(discarded()[0][0])).toContain("AETHERA_SERVER_PIDS_LIMIT");
  });

  it("is not said on a Docker with it, nor while hardening is off", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const able = localHost("/data/run");
    await able.host.containers.deploy(SERVER, SPEC);
    delete process.env.AETHERA_SERVER_HARDENING;
    const off = localHost("/data/run");
    off.docker.info.mockResolvedValue({ PidsLimit: false });
    await off.host.containers.deploy(SERVER, SPEC);
    expect(discarded()).toEqual([]);
    expect(off.docker.info).not.toHaveBeenCalled();
  });
});

describe("a server's container on a node", () => {
  function setup(images?: Record<string, string[]>) {
    const local = localHost("/srv/aethera/data", images);
    return { ...local, host: guardHost(local.host) };
  }

  async function handler(host: ReturnType<typeof setup>["host"]) {
    const state: RunnerState = {
      nodeId: NODE,
      nodeName: "n",
      panelUrl: "https://panel.test",
      panelPublicKey: panel.publicKey,
      panelId: "x",
      highestGeneration: 1,
      enrolledAt: new Date().toISOString(),
    };
    await saveState(stateDir, state);
    return new OrderHandler({
      nodeId: NODE,
      panelPublicKey: panel.publicKey,
      store: new StateStore(stateDir, state),
      ownSession: (id) => id === SESSION,
      host,
    });
  }

  let nextId = 1;
  function order(type: string, args: Record<string, unknown>) {
    return signOrder(panel.privateKeyPem, {
      id: nextId++,
      type,
      args,
      nodeId: NODE,
      generation: 1,
      issuedAt: Date.now(),
      session: SESSION,
    });
  }
  const deployOrder = (spec: Record<string, unknown>) => order("containers.deploy", { server: SERVER, spec });

  it("is created exactly as before while the runner's setting is off", async () => {
    const { host, created, handed } = setup();
    const answer = await (await handler(host)).handle(deployOrder(SPEC));

    expect(answer).toMatchObject({ ok: true, result: { containerId: CID } });
    expect(handed[0]).not.toHaveProperty("security");
    expect(created[0].HostConfig).toEqual(hostConfigBefore("/srv/aethera/data"));
  });

  it("is hardened when the runner's own environment says so", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const { host, created } = setup();
    const answer = await (await handler(host)).handle(deployOrder(SPEC));

    expect(answer).toMatchObject({ ok: true, result: { containerId: CID } });
    expect(created[0].HostConfig).toEqual({ ...hostConfigBefore("/srv/aethera/data"), ...HARDENED });
    expect(created[0].Labels?.[HARDENED_LABEL]).toBe("true");
  });

  it("is reported hardened without a pids limit when the runner's Docker cannot set one", async () => {
    const made = await madeWith("true");
    const { host, docker } = setup();
    docker.info.mockResolvedValue({ PidsLimit: false });
    docker.getContainer.mockReturnValue({
      inspect: async () => inspectOf({ ...made, HostConfig: { ...made.HostConfig, PidsLimit: null } }),
    });
    const answer = (await (await handler(host)).handle(order("containers.inspect", { containerId: CID }))) as {
      result: { labels: Record<string, string> };
    };
    expect(answer.result.labels[HARDENED_LABEL]).toBe("true");
  });

  it("is reported hardened to the panel only when it is, not by its image's label", async () => {
    const made = await madeWith(undefined);
    const { host, docker } = setup();
    docker.getContainer.mockReturnValue({ inspect: async () => inspectOf(made, { [HARDENED_LABEL]: "true" }) });
    const answer = (await (await handler(host)).handle(order("containers.inspect", { containerId: CID }))) as {
      ok: boolean;
      result: { labels: Record<string, string> };
    };
    expect(answer.ok).toBe(true);
    expect(answer.result.labels["aethera.type"]).toBe("minecraft");
    expect(answer.result.labels).not.toHaveProperty(HARDENED_LABEL);
  });

  it("is refused hardened with ENABLE_AUTOPAUSE, with the text the panel knows it by", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const { host, orchestrator } = setup();
    const answer = await (await handler(host)).handle(
      deployOrder({ ...SPEC, env: { ...SPEC.env, ENABLE_AUTOPAUSE: "TRUE" } }),
    );
    expect(answer).toEqual({
      orderId: expect.any(Number),
      ok: false,
      error: { code: "REFUSED", message: AUTOPAUSE_HARDENED_TEXT },
    });
    expect(orchestrator.deploy).not.toHaveBeenCalled();
  });

  it("is refused hardened when its image turns autopause on", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const { host, orchestrator } = setup({ "itzg/minecraft-server:java21": [...ITZG_ENV, "ENABLE_AUTOPAUSE=yes"] });
    const answer = await (await handler(host)).handle(deployOrder(SPEC));
    expect(answer).toMatchObject({ ok: false, error: { code: "REFUSED", message: AUTOPAUSE_HARDENED_TEXT } });
    expect(orchestrator.deploy).not.toHaveBeenCalled();
  });

  it.each([
    ["settings of its own", { security: { capAdd: ["SYS_ADMIN"] } }],
    ["a profile of its own", { securityProfile: "permissive" }],
    ["a pids limit of its own", { resources: { ...SPEC.resources, pids: { limit: 1_000_000 } } }],
  ])("cannot ask for %s, with the setting on or off", async (_what, extra) => {
    for (const value of [undefined, "true"]) {
      if (value === undefined) delete process.env.AETHERA_SERVER_HARDENING;
      else process.env.AETHERA_SERVER_HARDENING = value;
      const { host, orchestrator } = setup();
      const answer = await (await handler(host)).handle(deployOrder({ ...SPEC, ...extra }));
      expect(answer).toMatchObject({ ok: false, error: { code: "REFUSED" } });
      expect(orchestrator.deploy).not.toHaveBeenCalled();
    }
  });

  it.each([
    [undefined, false],
    ["true", true],
    ["off", false],
  ])("says whether it hardens (node.hardening) with the setting %j", async (value, on) => {
    if (value !== undefined) process.env.AETHERA_SERVER_HARDENING = value;
    const { host } = setup();
    const answer = await (await handler(host)).handle(order("node.hardening", {}));
    expect(answer).toEqual({ orderId: expect.any(Number), ok: true, result: { on } });
    // What the panel takes of the answer.
    expect(ORDER_RESULTS["node.hardening" as keyof typeof ORDER_RESULTS]({ on })).toEqual({ on });
  });

  it("node.hardening takes no arguments, and the panel takes nothing but `on` back", async () => {
    const { host } = setup();
    const answer = await (await handler(host)).handle(order("node.hardening", { on: false }));
    expect(answer).toMatchObject({ ok: false, error: { code: "REFUSED" } });
    const parse = ORDER_RESULTS["node.hardening" as keyof typeof ORDER_RESULTS];
    expect(() => parse({ on: true, extra: 1 })).toThrow();
    expect(() => parse({ on: "true" })).toThrow();
    expect(() => parse({})).toThrow();
  });
});
