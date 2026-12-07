import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { buildContainerConfig, mergePresetConfig, type ContainerConfig } from "@pruefertit/docker-orchestrator";

import { createLocalHost } from "@/host/local";
import { serverHardening, SERVER_CAPABILITIES } from "@/host/local/hardening";
import { guardHost } from "@/host/guard";
import { generateKeyPair } from "@/host/protocol/keys";
import { signOrder } from "@/host/protocol/messages";
import { OrderHandler } from "@/host/runner/orders";
import { StateStore, saveState, type RunnerState } from "@/host/runner/state";

// AETHERA_SERVER_HARDENING (default off): a server's container is created
// with no-new-privileges and only the capabilities the itzg image needs. Off,
// the container is created exactly as before, on the panel's machine and on a
// node (where the runner reads the setting from its own environment).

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
};

/**
 * A local host on a stand-in for Docker. Its orchestrator does what the real
 * one does with a configuration before it asks Docker: merges the preset and
 * builds Docker's create options, which are kept.
 */
function localHost(dataDir: string) {
  const created: { HostConfig?: Record<string, unknown> }[] = [];
  const handed: Record<string, unknown>[] = [];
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
  const docker = { getContainer: vi.fn(), listContainers: vi.fn(), ping: vi.fn() };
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
  return { host, orchestrator, created, handed };
}

let stateDir: string;
let savedSetting: string | undefined;

beforeEach(async () => {
  savedSetting = process.env.AETHERA_SERVER_HARDENING;
  delete process.env.AETHERA_SERVER_HARDENING;
  stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-hardening-"));
});

afterEach(async () => {
  if (savedSetting === undefined) delete process.env.AETHERA_SERVER_HARDENING;
  else process.env.AETHERA_SERVER_HARDENING = savedSetting;
  await rm(stateDir, { recursive: true, force: true });
});

describe("the setting", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["false", false],
    ["0", false],
    ["no", false],
    ["off", false],
    ["yes", false],
    ["true", true],
    ["TRUE", true],
    [" true ", true],
    ["1", true],
  ])("AETHERA_SERVER_HARDENING=%j is %s", (value, on) => {
    expect(serverHardening(value === undefined ? {} : { AETHERA_SERVER_HARDENING: value })).toBe(on);
  });

  it("is read from the environment of the program", () => {
    expect(serverHardening()).toBe(false);
    process.env.AETHERA_SERVER_HARDENING = "true";
    expect(serverHardening()).toBe(true);
  });

  it("keeps the capabilities the itzg image needs, and no others", () => {
    expect([...SERVER_CAPABILITIES]).toEqual(["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"]);
  });
});

describe("a server's container on the panel's machine", () => {
  it("is created exactly as before while the setting is off", async () => {
    const { host, created, handed } = localHost("/data/run");
    await host.containers.deploy(SERVER, SPEC);

    expect(handed[0]).not.toHaveProperty("security");
    expect(handed[0]).not.toHaveProperty("securityProfile");
    expect(created[0].HostConfig).toEqual(hostConfigBefore("/data/run"));
  });

  it.each(["false", "0", ""])("is created exactly as before with the setting %j", async (value) => {
    process.env.AETHERA_SERVER_HARDENING = value;
    const { host, created } = localHost("/data/run");
    await host.containers.deploy(SERVER, SPEC);
    expect(created[0].HostConfig).toEqual(hostConfigBefore("/data/run"));
  });

  it.each(["true", "1"])("drops every capability but the server's, and new privileges, with the setting %j", async (value) => {
    process.env.AETHERA_SERVER_HARDENING = value;
    const { host, created } = localHost("/data/run");
    await host.containers.deploy(SERVER, SPEC);

    expect(created[0].HostConfig).toEqual({ ...hostConfigBefore("/data/run"), ...HARDENED });
    expect(created[0].HostConfig).not.toHaveProperty("Privileged");
  });

  it("changes nothing else of the container: name, mount, labels, environment", async () => {
    const off = localHost("/data/run");
    await off.host.containers.deploy(SERVER, SPEC);
    process.env.AETHERA_SERVER_HARDENING = "true";
    const on = localHost("/data/run");
    await on.host.containers.deploy(SERVER, SPEC);

    const { security, ...rest } = on.handed[0];
    expect(security).toBeDefined();
    expect(rest).toEqual(off.handed[0]);
    const { HostConfig: hostOn, ...createdOn } = on.created[0];
    const { HostConfig: hostOff, ...createdOff } = off.created[0];
    expect(createdOn).toEqual(createdOff);
    expect(hostOn).toEqual({ ...hostOff, ...HARDENED });
  });
});

describe("a server's container on a node", () => {
  function setup() {
    const local = localHost("/srv/aethera/data");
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
  function deployOrder(spec: Record<string, unknown>) {
    return signOrder(panel.privateKeyPem, {
      id: nextId++,
      type: "containers.deploy",
      args: { server: SERVER, spec },
      nodeId: NODE,
      generation: 1,
      issuedAt: Date.now(),
      session: SESSION,
    });
  }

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
  });

  it.each([
    ["settings of its own", { security: { capAdd: ["SYS_ADMIN"] } }],
    ["a profile of its own", { securityProfile: "permissive" }],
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
});
