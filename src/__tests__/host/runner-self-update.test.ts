import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  confirmUpdate,
  helperOptions,
  HELPER_NAME,
  lastUpdateFailure,
  nextRunnerConfig,
  pinnedOf,
  repositoryOf,
  RunnerUpdater,
  runUpdateHelper,
  UPDATE_FILE,
  UPDATE_OK_FILE,
  UPDATE_RESULT_FILE,
  type ContainerInfo,
  type ImageInfo,
  type UpdateDocker,
} from "@/host/runner/self-update";

const OLD_DIGEST = `sha256:${"1".repeat(64)}`;
const NEW_DIGEST = `sha256:${"2".repeat(64)}`;
const REPO = "ghcr.io/jaameypr/aethera-runner";
const OLD_IMAGE = `${REPO}@${OLD_DIGEST}`;
const NEW_IMAGE = `${REPO}@${NEW_DIGEST}`;
const RUNNER_ID = "a1b2c3d4e5f6".padEnd(64, "0");
const SERVER_ID = "fedcba987654".padEnd(64, "9");

function runnerInfo(over: Partial<ContainerInfo> = {}): ContainerInfo {
  return {
    Id: RUNNER_ID,
    Name: "/aethera-runner",
    Image: "sha256:oldimageid",
    Config: {
      Image: OLD_IMAGE,
      Hostname: RUNNER_ID.slice(0, 12),
      Env: [
        "PATH=/usr/local/bin:/usr/bin",
        "NODE_VERSION=20.1.0",
        "AETHERA_DATA_DIR=/srv/aethera",
        "AETHERA_BACKUP_DIR=/srv/aethera-backups",
        "AETHERA_ALLOWED_IMAGES=example/img",
      ],
      Cmd: ["run"],
      Labels: { "aethera.type": "runner", "org.opencontainers.image.version": "1.2.0" },
    },
    HostConfig: {
      Binds: [
        "aethera-runner:/var/lib/aethera-runner",
        "/var/run/docker.sock:/var/run/docker.sock",
        "/srv/aethera:/srv/aethera",
      ],
      RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 },
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
      NetworkMode: "aethera-net",
      Privileged: false,
      PortBindings: {},
      ShmSize: 67108864,
    },
    NetworkSettings: {
      Networks: {
        "aethera-net": { Aliases: ["aethera-runner", RUNNER_ID.slice(0, 12)] },
        "panel-net": { Aliases: ["runner", RUNNER_ID.slice(0, 12)] },
      },
    },
    Mounts: [
      { Type: "volume", Name: "aethera-runner", Source: "/var/lib/docker/volumes/aethera-runner/_data", Destination: "/var/lib/aethera-runner" },
      { Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" },
      { Type: "bind", Source: "/srv/aethera", Destination: "/srv/aethera" },
    ],
    State: { Running: true },
    ...over,
  };
}

const oldImageInfo: ImageInfo = {
  Id: "sha256:oldimageid",
  RepoDigests: [OLD_IMAGE],
  Config: {
    Env: ["PATH=/usr/local/bin:/usr/bin", "NODE_VERSION=20.1.0"],
    Labels: { "org.opencontainers.image.version": "1.2.0" },
  },
};

/** A Docker of a few containers in memory, with every call written down. */
class FakeDocker implements UpdateDocker {
  containers = new Map<string, ContainerInfo>();
  images = new Map<string, ImageInfo>();
  calls: string[] = [];
  created: Record<string, unknown>[] = [];
  connected: { network: string; id: string; aliases: string[] }[] = [];
  /** What happens when a container is started: the new runner says it is up, or dies. */
  onStart: (id: string) => void | Promise<void> = () => {};
  failPull = false;
  next = 0;

  find(ref: string): ContainerInfo | undefined {
    for (const c of this.containers.values()) {
      if (c.Id === ref || c.Name === `/${ref}` || (ref.length >= 12 && c.Id.startsWith(ref))) return c;
    }
    return undefined;
  }
  async inspect(ref: string) {
    this.calls.push(`inspect ${ref}`);
    const c = this.find(ref);
    return c ? structuredClone(c) : null;
  }
  /** What the `version` command of an image it pulled says; null: nothing readable. */
  pulledVersion: string | null = "1.3.0";
  async versionOf(image: string) {
    this.calls.push(`version ${image}`);
    return this.pulledVersion;
  }
  async imageInfo(ref: string) {
    return this.images.get(ref) ?? null;
  }
  async pull(image: string) {
    this.calls.push(`pull ${image}`);
    if (this.failPull) throw new Error("pull failed");
    this.images.set(image, {
      Id: "sha256:newimageid",
      RepoDigests: [image],
      Config: {
        Env: ["PATH=/usr/local/bin:/usr/bin", "NODE_VERSION=20.9.0"],
        Labels: {},
      },
    });
  }
  async create(options: Record<string, unknown>) {
    const id = `${String(++this.next).padStart(12, "c")}`.padEnd(64, "e");
    this.calls.push(`create ${String(options.name)}`);
    this.created.push(options);
    const net = options.NetworkingConfig as { EndpointsConfig?: Record<string, { Aliases?: string[] }> } | undefined;
    this.containers.set(id, {
      Id: id,
      Name: `/${String(options.name)}`,
      Image: "sha256:newimageid",
      Config: { Image: String(options.Image), Env: options.Env as string[], Cmd: options.Cmd as string[], Labels: options.Labels as Record<string, string> },
      HostConfig: options.HostConfig as ContainerInfo["HostConfig"],
      NetworkSettings: { Networks: { ...(net?.EndpointsConfig ?? {}) } },
      State: { Running: false },
    });
    return id;
  }
  async start(id: string) {
    this.calls.push(`start ${this.find(id)?.Name ?? id}`);
    const c = this.find(id)!;
    c.State = { Running: true };
    await this.onStart(c.Id);
  }
  async stop(id: string) {
    this.calls.push(`stop ${this.find(id)?.Name ?? id}`);
    this.find(id)!.State = { Running: false };
  }
  async rename(id: string, name: string) {
    this.calls.push(`rename ${this.find(id)?.Name} ${name}`);
    this.find(id)!.Name = `/${name}`;
  }
  async remove(id: string) {
    const c = this.find(id);
    this.calls.push(`remove ${c?.Name ?? id}`);
    if (c) this.containers.delete(c.Id);
  }
  async connect(network: string, id: string, aliases: string[]) {
    this.calls.push(`connect ${network}`);
    this.connected.push({ network, id, aliases });
  }
}

let dir: string;
let docker: FakeDocker;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "self-update-"));
  docker = new FakeDocker();
  docker.containers.set(RUNNER_ID, runnerInfo());
  docker.containers.set(SERVER_ID, {
    Id: SERVER_ID,
    Name: "/mc-survival",
    Image: "sha256:itzg",
    Config: { Image: "itzg/minecraft-server:stable", Labels: { "aethera.type": "minecraft" } },
    HostConfig: {},
    State: { Running: true },
  });
  docker.images.set("sha256:oldimageid", oldImageInfo);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the images a runner tells apart", () => {
  it("reads the repository of a reference, with or without tag and digest", () => {
    expect(repositoryOf(NEW_IMAGE)).toBe(REPO);
    expect(repositoryOf(`${REPO}:1.3.0`)).toBe(REPO);
    expect(repositoryOf(`${REPO}:1.3.0@${NEW_DIGEST}`)).toBe(REPO);
    expect(repositoryOf("registry:5000/aethera-runner:1.3.0")).toBe("registry:5000/aethera-runner");
    expect(repositoryOf("registry:5000/aethera-runner")).toBe("registry:5000/aethera-runner");
  });

  it("says the image it runs, pinned: the reference it was started with, or the digest of that repository", () => {
    expect(pinnedOf(runnerInfo(), oldImageInfo)).toBe(OLD_IMAGE);
    const tagged = runnerInfo({ Config: { ...runnerInfo().Config, Image: `${REPO}:1.2.0` } });
    expect(pinnedOf(tagged, oldImageInfo)).toBe(OLD_IMAGE);
    expect(pinnedOf(tagged, { ...oldImageInfo, RepoDigests: [`other/repo@${OLD_DIGEST}`] })).toBeNull();
    expect(pinnedOf(tagged, null)).toBeNull();
  });
});

describe("the new runner's container: the old one's, on the new image", () => {
  it("keeps what was set for it and leaves out what came with the old image", () => {
    const { create, connect } = nextRunnerConfig(runnerInfo(), oldImageInfo, NEW_IMAGE, "aethera-runner");
    expect(create.name).toBe("aethera-runner");
    expect(create.Image).toBe(NEW_IMAGE);
    expect(create.Cmd).toEqual(["run"]);
    expect(create.Env).toEqual([
      "AETHERA_DATA_DIR=/srv/aethera",
      "AETHERA_BACKUP_DIR=/srv/aethera-backups",
      "AETHERA_ALLOWED_IMAGES=example/img",
    ]);
    expect(create.Labels).toEqual({ "aethera.type": "runner" });
    const host = create.HostConfig as Record<string, unknown>;
    expect(host.Binds).toEqual(runnerInfo().HostConfig.Binds);
    expect(host.RestartPolicy).toEqual({ Name: "unless-stopped", MaximumRetryCount: 0 });
    expect(host.LogConfig).toEqual(runnerInfo().HostConfig.LogConfig);
    expect(host.NetworkMode).toBe("aethera-net");
    // Not copied: a runner is never given more than the install command gives it.
    expect(host).not.toHaveProperty("Privileged");
    expect(host).not.toHaveProperty("PortBindings");
    // Every network it was in, with its names there; not the old container's own id.
    expect(create.NetworkingConfig).toEqual({ EndpointsConfig: { "aethera-net": { Aliases: ["aethera-runner"] } } });
    expect(connect).toEqual([{ network: "panel-net", aliases: ["runner"] }]);
  });

  it("joins no network by name when it ran on the host's network", () => {
    const hostNet = runnerInfo({
      HostConfig: { ...runnerInfo().HostConfig, NetworkMode: "host" },
      NetworkSettings: { Networks: { host: { Aliases: null } } },
    });
    const a = nextRunnerConfig(hostNet, oldImageInfo, NEW_IMAGE, "aethera-runner");
    expect(a.create.NetworkingConfig).toBeUndefined();
    expect(a.connect).toEqual([]);
  });

  it("starts on the default bridge, and joins again the network it was connected to later (the panel's own machine)", () => {
    const panelMachine = runnerInfo({
      HostConfig: { ...runnerInfo().HostConfig, NetworkMode: "bridge" },
      NetworkSettings: {
        Networks: { bridge: { Aliases: null }, "aethera-net": { Aliases: [RUNNER_ID.slice(0, 12), "aethera-runner"] } },
      },
    });
    const b = nextRunnerConfig(panelMachine, oldImageInfo, NEW_IMAGE, "aethera-runner");
    expect(b.create.NetworkingConfig).toBeUndefined();
    expect((b.create.HostConfig as Record<string, unknown>).NetworkMode).toBe("bridge");
    expect(b.connect).toEqual([{ network: "aethera-net", aliases: ["aethera-runner"] }]);
  });
});

describe("server hardening turned on or off with an update (install command --update --server-hardening)", () => {
  const withSetting = (value: string) =>
    runnerInfo({ Config: { ...runnerInfo().Config, Env: [...(runnerInfo().Config.Env ?? []), `AETHERA_SERVER_HARDENING=${value}`] } });

  it("sets AETHERA_SERVER_HARDENING of the new runner, in place of the old one's", () => {
    for (const [old, on, expected] of [
      [runnerInfo(), true, "true"],
      [withSetting("false"), true, "true"],
      [withSetting("true"), false, "false"],
      [withSetting("1"), false, "false"],
    ] as const) {
      const { create } = nextRunnerConfig(old, oldImageInfo, NEW_IMAGE, "aethera-runner", { serverHardening: on });
      const env = create.Env as string[];
      expect(env.filter((e) => e.startsWith("AETHERA_SERVER_HARDENING="))).toEqual([`AETHERA_SERVER_HARDENING=${expected}`]);
      // Nothing else of what was set for it changes.
      expect(env.filter((e) => !e.startsWith("AETHERA_SERVER_HARDENING="))).toEqual([
        "AETHERA_DATA_DIR=/srv/aethera",
        "AETHERA_BACKUP_DIR=/srv/aethera-backups",
        "AETHERA_ALLOWED_IMAGES=example/img",
      ]);
    }
  });

  it("keeps the pids limit set for the node (AETHERA_SERVER_PIDS_LIMIT) across an update (#132)", () => {
    const old = runnerInfo({
      Config: { ...runnerInfo().Config, Env: [...(runnerInfo().Config.Env ?? []), "AETHERA_SERVER_PIDS_LIMIT=8192"] },
    });
    const { create } = nextRunnerConfig(old, oldImageInfo, NEW_IMAGE, "r", { serverHardening: true });
    expect(create.Env).toContain("AETHERA_SERVER_PIDS_LIMIT=8192");
  });

  it("keeps the old runner's setting, or its lack of one, when not told", () => {
    expect(nextRunnerConfig(withSetting("false"), oldImageInfo, NEW_IMAGE, "r").create.Env).toContain("AETHERA_SERVER_HARDENING=false");
    expect(
      (nextRunnerConfig(runnerInfo(), oldImageInfo, NEW_IMAGE, "r").create.Env as string[]).some((e) =>
        e.startsWith("AETHERA_SERVER_HARDENING="),
      ),
    ).toBe(false);
  });

  it("replaces the runner on the image it runs already, with the new setting", async () => {
    docker.containers.set(RUNNER_ID, runnerInfo({ Config: { ...runnerInfo().Config, Image: NEW_IMAGE } }));
    docker.onStart = async (id) => {
      const c = docker.find(id)!;
      if (c.Name === "/aethera-runner") await confirmUpdate(dir, NEW_IMAGE);
    };
    const code = await runUpdateHelper({
      docker,
      stateDir: dir,
      container: RUNNER_ID,
      image: NEW_IMAGE,
      serverHardening: true,
      startDelayMs: 0,
      waitMs: 2_000,
      pollMs: 10,
    });
    expect(code).toBe(0);
    expect(docker.find("aethera-runner")!.Config.Env).toContain("AETHERA_SERVER_HARDENING=true");
    expect(docker.find(SERVER_ID)!.State).toEqual({ Running: true });
  });

  it("reads the helper's options: --server-hardening on or off, nothing else", () => {
    const base = ["--container", "aethera-runner", "--image", NEW_IMAGE];
    expect(helperOptions(base)).toEqual({ container: "aethera-runner", image: NEW_IMAGE });
    expect(helperOptions([...base, "--server-hardening", "on"])).toMatchObject({ serverHardening: true });
    expect(helperOptions([...base, "--server-hardening", "off"])).toMatchObject({ serverHardening: false });
    expect(() => helperOptions([...base, "--server-hardening", "maybe"])).toThrow(/on or off/);
    expect(() => helperOptions([...base, "--server-hardening"])).toThrow(/on or off/);
    expect(() => helperOptions(["--image", NEW_IMAGE])).toThrow(/--container/);
  });
});

describe("the runner starts its update (the order node.update)", () => {
  function updater() {
    // The state folder as the runner sees it in its container (update() writes nothing there).
    return new RunnerUpdater({
      docker,
      stateDir: "/var/lib/aethera-runner",
      hostname: () => RUNNER_ID.slice(0, 12),
      version: "1.2.0",
    });
  }

  it("says the image it runs, pinned by digest", async () => {
    expect(await updater().selfImage()).toBe(OLD_IMAGE);
  });

  it("refuses an image not pinned by digest, or of another repository", async () => {
    await expect(updater().update(`${REPO}:1.3.0`)).rejects.toThrow(/pinned/);
    await expect(updater().update(`evil.example/aethera-runner@${NEW_DIGEST}`)).rejects.toThrow(/repository/);
    expect(docker.calls.filter((c) => c.startsWith("pull"))).toEqual([]);
  });

  it("does nothing when it runs that image already", async () => {
    expect(await updater().update(OLD_IMAGE)).toEqual({ state: "current" });
    expect(docker.created).toEqual([]);
  });

  it("pulls the image and starts a helper from it that only sees Docker and the runner's state", async () => {
    expect(await updater().update(NEW_IMAGE)).toEqual({ state: "updating" });
    expect(docker.calls).toContain(`pull ${NEW_IMAGE}`);
    const helper = docker.created[0];
    expect(helper.name).toBe(HELPER_NAME);
    expect(helper.Image).toBe(NEW_IMAGE);
    expect(helper.Cmd).toEqual(["update-helper", "--container", RUNNER_ID, "--image", NEW_IMAGE]);
    expect(helper.HostConfig).toMatchObject({
      AutoRemove: true,
      NetworkMode: "none",
      Binds: ["aethera-runner:/var/lib/aethera-runner", "/var/run/docker.sock:/var/run/docker.sock"],
    });
    expect(docker.calls).toContain(`start /${HELPER_NAME}`);
    // Nothing else is touched: not the runner, not a server.
    expect(docker.calls.some((c) => c.startsWith("stop") || c.startsWith("remove") || c.startsWith("rename"))).toBe(false);
  });

  it("refuses an image of an older runner, or one that does not say its version, before any helper runs", async () => {
    // Asked of the image itself, run with nothing: see versionInLogs and dockerForUpdate.
    docker.pulledVersion = "1.1.9";
    await expect(updater().update(NEW_IMAGE)).rejects.toThrow(/older than this runner \(1\.2\.0\)/);
    docker.pulledVersion = "1.2.0-rc.1";
    await expect(updater().update(NEW_IMAGE)).rejects.toThrow(/older/);
    docker.pulledVersion = null;
    await expect(updater().update(NEW_IMAGE)).rejects.toThrow(/does not say which runner version/);
    docker.pulledVersion = "edge";
    await expect(updater().update(NEW_IMAGE)).rejects.toThrow(/does not say which runner version/);
    expect(docker.created).toEqual([]);
  });

  it("refuses another build of its own version: only its own image has that version, and that is nothing to do (review P3)", async () => {
    docker.pulledVersion = "1.2.0";
    await expect(updater().update(NEW_IMAGE)).rejects.toThrow(/same version as this runner \(1\.2\.0\), but another build/);
    expect(docker.created).toEqual([]);
    // Its own image: nothing to do, nothing pulled.
    docker.calls = [];
    expect(await updater().update(OLD_IMAGE)).toEqual({ state: "current" });
    expect(docker.calls.filter((c) => c.startsWith("pull"))).toEqual([]);
    // A newer one, also a newer build of a pre-release, is taken.
    docker.pulledVersion = "1.2.1-edge.g0123abc";
    expect(await updater().update(NEW_IMAGE)).toEqual({ state: "updating" });
  });

  it("refuses when its own container was started from an image's id, naming no repository", async () => {
    docker.find(RUNNER_ID)!.Config.Image = `sha256:${"a".repeat(64)}`;
    await expect(updater().update(`sha256@sha256:${"b".repeat(64)}`)).rejects.toThrow(/names no image repository/);
    expect(docker.calls.filter((c) => c.startsWith("pull"))).toEqual([]);
  });

  it("refuses while an update is under way", async () => {
    await docker.create({ name: HELPER_NAME, Image: NEW_IMAGE });
    docker.find(HELPER_NAME)!.State = { Running: true };
    await expect(updater().update(NEW_IMAGE)).rejects.toThrow(/under way/);
  });

  it("refuses when it cannot find its own container", async () => {
    docker.containers.delete(RUNNER_ID);
    await expect(updater().update(NEW_IMAGE)).rejects.toThrow(/by hand/);
  });
});

describe("the helper replaces the runner's container", () => {
  /** The new runner opens a session: it confirms the update as runner.ts does. */
  function newRunnerComesUp() {
    docker.onStart = async (id) => {
      const c = docker.find(id)!;
      if (c.Name === "/aethera-runner" && c.Config.Image === NEW_IMAGE) await confirmUpdate(dir, NEW_IMAGE);
    };
  }

  const run = () =>
    runUpdateHelper({ docker, stateDir: dir, container: RUNNER_ID, image: NEW_IMAGE, startDelayMs: 0, waitMs: 2_000, pollMs: 10 });

  it("starts the new runner under the old name, in the old networks, then removes the old one; no server is touched", async () => {
    newRunnerComesUp();
    expect(await run()).toBe(0);
    const runner = docker.find("aethera-runner")!;
    expect(runner.Config.Image).toBe(NEW_IMAGE);
    expect(runner.Id).not.toBe(RUNNER_ID);
    expect(docker.find(RUNNER_ID)).toBeUndefined();
    expect(docker.connected).toEqual([{ network: "panel-net", id: runner.Id, aliases: ["runner"] }]);
    expect(docker.calls.filter((c) => c.includes("mc-survival") || c.includes(SERVER_ID))).toEqual([]);
    expect(docker.find(SERVER_ID)!.State).toEqual({ Running: true });
    const result = JSON.parse(await readFile(path.join(dir, UPDATE_RESULT_FILE), "utf8"));
    expect(result).toMatchObject({ to: NEW_IMAGE, ok: true });
    expect(await lastUpdateFailure(dir)).toBeNull();
    // The old one was out of the way before the new one took its name.
    const order = docker.calls.filter((c) => /^(rename|stop|create|start|remove)/.test(c));
    expect(order).toEqual([
      "rename /aethera-runner aethera-runner-old",
      "stop /aethera-runner-old",
      "create aethera-runner",
      "start /aethera-runner",
      "remove /aethera-runner-old",
    ]);
  });

  it("goes back to the old runner when the new one stops", async () => {
    docker.onStart = (id) => {
      const c = docker.find(id)!;
      if (c.Config.Image === NEW_IMAGE) c.State = { Running: false, ExitCode: 1 };
    };
    expect(await run()).toBe(1);
    const runner = docker.find("aethera-runner")!;
    expect(runner.Id).toBe(RUNNER_ID);
    expect(runner.State?.Running).toBe(true);
    expect([...docker.containers.values()].filter((c) => c.Config.Image === NEW_IMAGE)).toEqual([]);
    expect(await lastUpdateFailure(dir)).toEqual({ image: NEW_IMAGE, error: expect.stringMatching(/stopped/) });
  });

  it("goes back to the old runner when the new one never reaches the panel", async () => {
    expect(await run()).toBe(1);
    expect(docker.find("aethera-runner")!.Id).toBe(RUNNER_ID);
    expect(docker.find(RUNNER_ID)!.State?.Running).toBe(true);
    expect(await lastUpdateFailure(dir)).toEqual({ image: NEW_IMAGE, error: expect.stringMatching(/panel/) });
  });

  it("goes back to the old runner when the new container cannot be made", async () => {
    docker.create = async () => {
      throw new Error("no such image");
    };
    expect(await run()).toBe(1);
    expect(docker.find("aethera-runner")!.Id).toBe(RUNNER_ID);
    expect(docker.find(RUNNER_ID)!.State?.Running).toBe(true);
  });

  it("finds a runner an update stopped half-way under its old-name", async () => {
    docker.find(RUNNER_ID)!.Name = "/aethera-runner-old";
    docker.find(RUNNER_ID)!.State = { Running: false };
    newRunnerComesUp();
    const code = await runUpdateHelper({ docker, stateDir: dir, container: "aethera-runner", image: NEW_IMAGE, startDelayMs: 0, waitMs: 2_000, pollMs: 10 });
    expect(code).toBe(0);
    expect(docker.find("aethera-runner")!.Config.Image).toBe(NEW_IMAGE);
  });
});

describe("a runner says it is up after an update", () => {
  it("only the runner of the image the update is for", async () => {
    await writeFile(path.join(dir, UPDATE_FILE), JSON.stringify({ nonce: "n".repeat(22), to: NEW_IMAGE, name: "aethera-runner" }));
    await confirmUpdate(dir, OLD_IMAGE);
    await expect(readFile(path.join(dir, UPDATE_OK_FILE), "utf8")).rejects.toThrow();
    await confirmUpdate(dir, NEW_IMAGE);
    expect(await readFile(path.join(dir, UPDATE_OK_FILE), "utf8")).toBe("n".repeat(22));
  });

  it("does nothing without an update under way", async () => {
    await confirmUpdate(dir, NEW_IMAGE);
    await expect(readFile(path.join(dir, UPDATE_OK_FILE), "utf8")).rejects.toThrow();
  });
});

describe("an image's version, as its own output says it", () => {
  it("reads the first line of Docker's framed log stream, or of plain output", async () => {
    const { versionInLogs } = await import("@/host/runner/self-update");
    const frame = (stream: number, text: string) => {
      const body = Buffer.from(text);
      const head = Buffer.alloc(8);
      head[0] = stream;
      head.writeUInt32BE(body.length, 4);
      return Buffer.concat([head, body]);
    };
    expect(versionInLogs(Buffer.concat([frame(2, "warning\n"), frame(1, "1.3.0\n")]))).toBe("1.3.0");
    expect(versionInLogs(Buffer.from("1.2.0\n"))).toBe("1.2.0");
    expect(versionInLogs(Buffer.from(""))).toBeNull();
    expect(versionInLogs(Buffer.from("x".repeat(100)))).toBeNull();
  });
});

describe("versions compared", () => {
  it("orders major, minor and patch, a pre-release below its release, and names what is not a version", async () => {
    const { compareVersions } = await import("@/host/runner/self-update");
    expect(compareVersions("1.3.0", "1.2.9")).toBe(1);
    expect(compareVersions("1.10.0", "1.9.0")).toBe(1);
    expect(compareVersions("1.3.0", "1.3.0")).toBe(0);
    expect(compareVersions("1.3.0-rc.1", "1.3.0")).toBe(-1);
    expect(compareVersions("1.3.0", "1.3.0-rc.1")).toBe(1);
    expect(compareVersions("2.0.0", "10.0.0")).toBe(-1);
    expect(compareVersions("edge", "1.3.0")).toBeNull();
    expect(compareVersions("", "1.3.0")).toBeNull();
  });

  it("orders pre-releases as semver does: numeric parts as numbers and below words, a shorter list first (review P2)", async () => {
    const { compareVersions } = await import("@/host/runner/self-update");
    expect(compareVersions("1.3.0-experimental.10", "1.3.0-experimental.9")).toBe(1);
    expect(compareVersions("1.3.0-experimental.9", "1.3.0-experimental.10")).toBe(-1);
    expect(compareVersions("1.3.0-beta.2", "1.3.0-beta.11")).toBe(-1);
    expect(compareVersions("1.3.0-edge.g0123abc", "1.3.0")).toBe(-1);
    expect(compareVersions("1.3.0", "1.3.0-edge.g0123abc")).toBe(1);
    expect(compareVersions("1.3.0-edge.g0123abc", "1.2.0")).toBe(1);
    expect(compareVersions("1.3.0-alpha", "1.3.0-alpha.1")).toBe(-1);
    expect(compareVersions("1.3.0-alpha.1", "1.3.0-alpha.beta")).toBe(-1);
    expect(compareVersions("1.3.0-1", "1.3.0-alpha")).toBe(-1);
    expect(compareVersions("1.3.0-rc.1", "1.3.0-beta.11")).toBe(1);
    expect(compareVersions("1.3.0-edge.g0123abc", "1.3.0-edge.g0123abc")).toBe(0);
    expect(compareVersions("1.3.0-edge.123456789012345678901", "1.3.0-edge.99")).toBe(1);
    // Not versions: an empty part, a part with a leading zero, a dangling dash.
    expect(compareVersions("1.3.0-a..b", "1.3.0")).toBeNull();
    expect(compareVersions("1.3.0-rc.01", "1.3.0")).toBeNull();
    expect(compareVersions("1.3.0-", "1.3.0")).toBeNull();
  });
});

describe("a runner does not update itself while work runs on it (review P1)", () => {
  it("refuses node.update while a backup job runs or a transfer is open, and updates once they ended", async () => {
    const { createHandlers } = await import("@/host/runner/handlers");
    const { RunningJobs } = await import("@/host/runner/jobs");
    const jobs = new RunningJobs();
    const transfers = {
      count: 0,
      receive: () => {
        throw new Error("not used");
      },
      send: async () => {
        throw new Error("not used");
      },
    };
    const asked: string[] = [];
    const handlers = createHandlers({
      host: {} as never,
      jobs,
      transfers,
      updater: {
        selfImage: async () => OLD_IMAGE,
        lastFailure: async () => null,
        update: async (image: string) => {
          asked.push(image);
          return { state: "updating" as const };
        },
      },
    });
    const update = () => handlers["node.update"]({ image: NEW_IMAGE });

    const restore = jobs.begin("restore", { id: "s1", projectKey: "p", identifier: "a" });
    await expect(update()).rejects.toThrow(/backup is being restored or made/);
    restore();
    const create = jobs.begin("create", { id: "s2", projectKey: "p", identifier: "b" });
    await expect(update()).rejects.toThrow(/backup is being restored or made/);
    create();
    transfers.count = 1;
    await expect(update()).rejects.toThrow(/Files are being copied/);
    expect(asked).toEqual([]);

    transfers.count = 0;
    expect(await update()).toEqual({ state: "updating" });
    expect(asked).toEqual([NEW_IMAGE]);
  });
});

describe("the version of a new image is asked in a locked-down container (review P8)", () => {
  it("runs as nobody, with few processes, a capped log and no network, and removes it with its volume", async () => {
    const { dockerForUpdate } = await import("@/host/runner/self-update");
    const removed: Record<string, unknown>[] = [];
    let created: Record<string, unknown> | null = null;
    let logsAsked: Record<string, unknown> | null = null;
    const line = Buffer.from("1.3.0\n");
    const framed = Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, line.length]), line]);
    const container = {
      start: async () => {},
      wait: async () => ({ StatusCode: 0 }),
      logs: async (options: Record<string, unknown>) => {
        logsAsked = options;
        return framed;
      },
      remove: async (options: Record<string, unknown>) => {
        removed.push(options);
      },
    };
    const client = {
      getContainer: () => ({ remove: async (options: Record<string, unknown>) => removed.push(options) }),
      createContainer: async (options: Record<string, unknown>) => {
        created = options;
        return container;
      },
    };
    const updating = dockerForUpdate(client as never, async () => {});
    expect(await updating.versionOf(NEW_IMAGE)).toBe("1.3.0");

    const host = (created as unknown as { HostConfig: Record<string, unknown> }).HostConfig;
    expect((created as unknown as Record<string, unknown>).User).toBe("65534:65534");
    expect(host).toMatchObject({
      NetworkMode: "none",
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      PidsLimit: 32,
      LogConfig: { Type: "json-file", Config: { "max-size": "64k", "max-file": "1" } },
    });
    expect(host.SecurityOpt).toEqual(["no-new-privileges:true"]);
    expect(logsAsked).toMatchObject({ stdout: true, stderr: false, tail: 5 });
    // The one before it (if any) and this one, each with its anonymous volume.
    expect(removed.length).toBe(2);
    for (const options of removed) expect(options).toMatchObject({ force: true, v: true });
  });
});

describe("the helper's way back is guarded (review P8)", () => {
  it("still starts the old runner and says what happened when putting its name back fails", async () => {
    docker.onStart = (id) => {
      const c = docker.find(id)!;
      if (c.Config.Image === NEW_IMAGE) c.State = { Running: false, ExitCode: 1 };
    };
    const rename = docker.rename.bind(docker);
    docker.rename = async (id: string, name: string) => {
      // Taking its old name back fails: the name is still held.
      if (name === "aethera-runner") throw new Error("Conflict. The container name is already in use");
      return rename(id, name);
    };
    const lines: string[] = [];
    const code = await runUpdateHelper({
      docker,
      stateDir: dir,
      container: RUNNER_ID,
      image: NEW_IMAGE,
      startDelayMs: 0,
      waitMs: 2_000,
      pollMs: 10,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(1);
    // It runs, under the name it had during the update.
    const old = docker.find(RUNNER_ID)!;
    expect(old.Name).toBe("/aethera-runner-old");
    expect(old.State?.Running).toBe(true);
    const failure = await lastUpdateFailure(dir);
    expect(failure?.error).toMatch(/stopped/);
    expect(failure?.error).toMatch(/aethera-runner-old/);
    expect(lines.join("\n")).toMatch(/--update/);
  });
});
