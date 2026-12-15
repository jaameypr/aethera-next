import { describe, it, expect, vi, beforeEach } from "vitest";
import dgram from "node:dgram";

// A program in a container cannot tell by listening whether a port of the
// host is free: it sees only its own container's ports. So the host asks
// Docker to publish the port for a throwaway container. That is what the
// start of a server does, and it sees containers and other programs alike.

const pkg = vi.hoisted(() => ({
  listContainers: vi.fn(),
  checkPortAvailable: vi.fn(),
}));

vi.mock("@pruefertit/docker-orchestrator", () => pkg);

import { createLocalHost } from "@/host/local";
import {
  containerIdCandidates,
  createOwnImageProbe,
  ownImage,
  publishProbe,
} from "@/host/local/port-probe";

const IMAGE = "sha256:0123456789abcdef";
const ID = "a".repeat(64);
const OTHER_ID = "b".repeat(64);

function dockerError(message: string, statusCode = 500): Error {
  return Object.assign(new Error(`(HTTP code ${statusCode}) server error - ${message}`), {
    statusCode,
    json: { message },
  });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

interface CreatedConfig {
  name: string;
  Image: string;
  Entrypoint: string[];
  Cmd: string[];
  Env?: string[];
  Labels: Record<string, string>;
  ExposedPorts: Record<string, object>;
  HostConfig: Record<string, unknown>;
}

function fakeDocker() {
  const probe = {
    start: vi.fn().mockResolvedValue(undefined),
    wait: vi.fn().mockResolvedValue({ StatusCode: 0 }),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const created: CreatedConfig[] = [];
  const docker = {
    createContainer: vi.fn(async (config: CreatedConfig) => {
      created.push(config);
      return probe;
    }),
    getContainer: vi.fn(),
  };
  return { docker, probe, created };
}

function setup(image: () => Promise<string | null> = async () => IMAGE) {
  const fake = fakeDocker();
  const host = createLocalHost({
    docker: {
      getDockerClient: vi.fn(async () => fake.docker) as never,
      getOrchestrator: vi.fn() as never,
    },
    storage: {} as never,
    portProbe: { image },
  });
  return { host, ...fake };
}

const published = (id: string, name: string, port: number, type = "tcp") => ({
  id,
  name,
  image: "x",
  state: "running",
  status: "Up",
  ports: [{ privatePort: port, publicPort: port, type }],
  created: 0,
});

beforeEach(() => {
  vi.clearAllMocks();
  pkg.listContainers.mockResolvedValue([]);
  pkg.checkPortAvailable.mockResolvedValue(true);
});

describe("a port that Docker is asked to publish for a moment", () => {
  it("is free when Docker can publish it", async () => {
    const { host, probe, created } = setup();

    expect(await host.ports.check(25565)).toEqual({ status: "free" });

    expect(created).toHaveLength(1);
    expect(probe.start).toHaveBeenCalledTimes(1);
    // Listening in this program says nothing about the host.
    expect(pkg.checkPortAvailable).not.toHaveBeenCalled();
  });

  it("publishes the port the way a server's container does, on the host's port of the same number", async () => {
    const { host, created } = setup();

    await host.ports.check(25565);

    expect(created[0].ExposedPorts).toEqual({ "25565/tcp": {} });
    expect(created[0].HostConfig.PortBindings).toEqual({ "25565/tcp": [{ HostPort: "25565" }] });
  });

  it("runs an image that is on the host already, with a command that ends at once", async () => {
    const { host, created } = setup();

    await host.ports.check(25565);

    expect(created[0].Image).toBe(IMAGE);
    expect(created[0].Entrypoint).toEqual(["node", "-e", "0"]);
    expect(created[0].Cmd).toEqual([]);
  });

  it("gives the container nothing: no folder, no privilege, none of this program's settings", async () => {
    process.env.NODES_TEST_SECRET = "not for a probe";
    const { host, created } = setup();

    await host.ports.check(25565);
    delete process.env.NODES_TEST_SECRET;

    const config = created[0];
    expect(config.HostConfig.Binds).toBeUndefined();
    expect(config.HostConfig.Mounts).toBeUndefined();
    expect(config.HostConfig.Privileged).toBeUndefined();
    expect(config.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(config.HostConfig.SecurityOpt).toEqual(["no-new-privileges"]);
    expect(config.HostConfig.ReadonlyRootfs).toBe(true);
    expect(config.HostConfig.NetworkMode).toBe("bridge");
    expect(config.HostConfig.RestartPolicy).toEqual({ Name: "no" });
    expect(config.Env).toEqual([]);
    expect(JSON.stringify(config)).not.toContain("not for a probe");
  });

  it("is removed by Docker itself, and is not taken for a server", async () => {
    const { host, probe, created } = setup();

    await host.ports.check(25565);

    expect(created[0].HostConfig.AutoRemove).toBe(true);
    expect(created[0].name).toMatch(/^aethera-port-probe-25565-[0-9a-f]{8}$/);
    // The panel follows the events of containers that carry this label.
    expect(created[0].Labels["aethera.type"]).toBeUndefined();
    expect(created[0].Labels["aethera.identifier"]).toBeUndefined();
    // Gone before the answer is given: the next check does not meet it.
    expect(probe.wait).toHaveBeenCalledWith({ condition: "removed" });
  });

  it.each([
    [
      "another container has it",
      "driver failed programming external connectivity on endpoint x (abc): Bind for 0.0.0.0:25565 failed: port is already allocated",
    ],
    [
      "a program of the host has it",
      "failed to set up container networking: failed to bind host port 0.0.0.0:25565/tcp: address already in use",
    ],
    [
      "a program of a Windows host has it",
      "ports are not available: exposing port TCP 0.0.0.0:25565 -> 127.0.0.1:0: listen tcp 0.0.0.0:25565: bind: Only one usage of each socket address (protocol/network address/port) is normally permitted.",
    ],
  ])("is taken when Docker cannot publish it because %s", async (_why, message) => {
    const { host, probe } = setup();
    probe.start.mockRejectedValue(dockerError(message));

    expect(await host.ports.check(25565)).toEqual({ status: "taken", by: "listener" });
    // Docker removes a container whose start failed; this makes sure of it.
    expect(probe.remove).toHaveBeenCalledWith({ force: true });
  });

  it("is unknown, not taken and not free, when the start fails for another reason", async () => {
    const { host, probe } = setup();
    probe.start.mockRejectedValue(dockerError("OCI runtime create failed: exec: \"node\": not found"));

    const answer = await host.ports.check(25565);

    expect(answer.status).toBe("unknown");
    expect(answer).toMatchObject({ reason: expect.stringContaining("OCI runtime create failed") });
    expect(probe.remove).toHaveBeenCalledWith({ force: true });
  });

  it("is unknown when the container cannot be created", async () => {
    const { host, docker, probe } = setup();
    docker.createContainer.mockRejectedValue(dockerError("No such image: sha256:0123", 404));

    const answer = await host.ports.check(25565);

    expect(answer).toMatchObject({ status: "unknown", reason: expect.stringContaining("No such image") });
    expect(probe.start).not.toHaveBeenCalled();
  });

  it("is still free when the container had gone before it could be waited for", async () => {
    const { host, probe } = setup();
    probe.wait.mockRejectedValue(dockerError("No such container: probe", 404));

    expect(await host.ports.check(25565)).toEqual({ status: "free" });
  });

  it("is not asked of Docker again when the container list names who has it", async () => {
    const { host, docker } = setup();
    pkg.listContainers.mockResolvedValue([published(OTHER_ID, "aethera-mc-proj-other", 25565)]);

    expect(await host.ports.check(25565)).toEqual({
      status: "taken",
      by: "container",
      container: "aethera-mc-proj-other",
    });
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  it("is free without asking when the server's own container is what has it", async () => {
    const { host, docker } = setup();
    pkg.listContainers.mockResolvedValue([published(ID, "aethera-mc-proj-mc", 25565)]);

    // Nothing else can have a port this container publishes, and a probe
    // would only run into the server's own container.
    expect(await host.ports.check(25565, { ignoreContainerId: ID })).toEqual({ status: "free" });
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  it("does not take the probe of another check for the one that has the port", async () => {
    const { host, docker } = setup();
    pkg.listContainers.mockResolvedValue([
      published(OTHER_ID, "aethera-port-probe-25565-0a1b2c3d", 25565),
      published(OTHER_ID, "/aethera-port-probe-25565-0a1b2c3e", 25565),
    ]);

    expect(await host.ports.check(25565)).toEqual({ status: "free" });
    expect(docker.createContainer).toHaveBeenCalledTimes(1);
  });

  it("is asked one check after the other, so that two checks never meet each other's container", async () => {
    const { host, docker, probe } = setup();
    const firstGone = deferred<{ StatusCode: number }>();
    probe.wait.mockReturnValueOnce(firstGone.promise);

    const first = host.ports.check(25565);
    const second = host.ports.check(25565);
    await vi.waitFor(() => expect(probe.wait).toHaveBeenCalledTimes(1));

    // The first container is still there: the second is not created yet.
    expect(docker.createContainer).toHaveBeenCalledTimes(1);

    firstGone.resolve({ StatusCode: 0 });

    expect(await first).toEqual({ status: "free" });
    expect(await second).toEqual({ status: "free" });
    expect(docker.createContainer).toHaveBeenCalledTimes(2);
  });

  it("goes on with the next check after one that failed", async () => {
    const { host, docker } = setup();
    docker.createContainer.mockRejectedValueOnce(dockerError("server error"));

    expect((await host.ports.check(25565)).status).toBe("unknown");
    expect(await host.ports.check(25566)).toEqual({ status: "free" });
  });

  it("is not tried when Docker could not even list its containers", async () => {
    const { host, docker } = setup();
    pkg.listContainers.mockRejectedValue(new Error("connect ECONNREFUSED"));

    expect(await host.ports.check(25565)).toEqual({
      status: "unknown",
      reason: "connect ECONNREFUSED",
    });
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  it("is unknown when the image to use could not be found out", async () => {
    const { host, docker } = setup(async () => {
      throw new Error("socket hang up");
    });

    expect(await host.ports.check(25565)).toEqual({ status: "unknown", reason: "socket hang up" });
    expect(docker.createContainer).not.toHaveBeenCalled();
    expect(pkg.checkPortAvailable).not.toHaveBeenCalled();
  });
});

describe("a quick check (the create page's, while typing)", () => {
  it("asks Docker's container list only, and starts no container", async () => {
    const { host, docker } = setup();
    pkg.listContainers.mockResolvedValue([published(OTHER_ID, "/other", 25570)]);

    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) => host.ports.check(25500 + i, { quick: true })),
    );

    expect(answers.every((a) => a.status === "unknown")).toBe(true);
    expect(await host.ports.check(25570, { quick: true })).toEqual({
      status: "taken",
      by: "container",
      container: "/other",
    });
    expect(docker.createContainer).not.toHaveBeenCalled();
    expect(pkg.checkPortAvailable).not.toHaveBeenCalled();
  });
});

describe("many checks at once", () => {
  it("probe one after the other up to a limit; beyond it the answer is unknown", async () => {
    const { host, docker, probe } = setup();
    const started = deferred();
    probe.start.mockImplementationOnce(() => started.promise);

    const answers = Promise.all(Array.from({ length: 30 }, (_, i) => host.ports.check(26000 + i)));
    await vi.waitFor(() => expect(docker.createContainer).toHaveBeenCalledTimes(1));
    started.resolve();
    const all = await answers;

    expect(all.filter((a) => a.status === "unknown").length).toBeGreaterThan(0);
    expect(docker.createContainer.mock.calls.length).toBeLessThanOrEqual(9);
  });
});

describe("two copies of the host in one process", () => {
  it("probe one after the other all the same", async () => {
    // Next.js can bundle the host code into several server chunks; each copy
    // builds a host of its own. Their probes must still not overlap.
    const first = setup();
    const second = setup();
    const started = deferred();
    first.probe.start.mockImplementationOnce(() => started.promise);

    const one = first.host.ports.check(27001);
    await vi.waitFor(() => expect(first.docker.createContainer).toHaveBeenCalledTimes(1));
    const two = second.host.ports.check(27001);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(second.docker.createContainer).not.toHaveBeenCalled();
    started.resolve();
    await Promise.all([one, two]);
    expect(second.docker.createContainer).toHaveBeenCalledTimes(1);
  });
});

describe("a Docker that does not answer", () => {
  it("gives the port check an answer after five seconds: unknown", async () => {
    vi.useFakeTimers();
    try {
      const { host } = setup();
      pkg.listContainers.mockReturnValue(new Promise(() => {}));
      pkg.checkPortAvailable.mockResolvedValue(true);

      const answer = host.ports.check(25565);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await answer).toMatchObject({ status: "unknown" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up looking for the panel's own image after five seconds: unknown", async () => {
    vi.useFakeTimers();
    try {
      const { host, docker } = setup(() => new Promise(() => {}));

      const answer = host.ports.check(25565);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await answer).toMatchObject({ status: "unknown" });
      expect(docker.createContainer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a program that does not run in a container", () => {
  it("listens on the port itself: it sees the host's ports, and has no image to use", async () => {
    const { host, docker } = setup(async () => null);
    pkg.checkPortAvailable.mockResolvedValue(false);

    expect(await host.ports.check(25565)).toEqual({ status: "taken", by: "listener" });
    expect(pkg.checkPortAvailable).toHaveBeenCalledWith(25565);
    expect(docker.createContainer).not.toHaveBeenCalled();
  });
});

describe("a port over UDP", () => {
  const udp = { protocol: "udp" as const };

  it("is taken by a container that publishes it over UDP, and not by one that does over TCP", async () => {
    const { host } = setup();
    pkg.listContainers.mockResolvedValue([published(OTHER_ID, "voice", 24454, "udp"), published(ID, "game", 25565)]);

    expect(await host.ports.check(24454, udp)).toEqual({ status: "taken", by: "container", container: "voice" });
    expect(await host.ports.check(25565, udp)).toEqual({ status: "free" });
    // The same numbers over TCP, with the protocol said and without.
    expect(await host.ports.check(24454)).toEqual({ status: "free" });
    expect(await host.ports.check(25565, { protocol: "tcp" })).toMatchObject({ status: "taken", container: "game" });
  });

  it("is the server's own when only its own container publishes it", async () => {
    const { host, docker } = setup();
    pkg.listContainers.mockResolvedValue([published(ID, "voice", 24454, "udp")]);
    expect(await host.ports.check(24454, { ...udp, ignoreContainerId: ID })).toEqual({ status: "free" });
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  it("is published by the probe over UDP, and only over UDP", async () => {
    const { host, created } = setup();
    expect(await host.ports.check(24454, udp)).toEqual({ status: "free" });
    expect(created[0].ExposedPorts).toEqual({ "24454/udp": {} });
    expect(created[0].HostConfig.PortBindings).toEqual({ "24454/udp": [{ HostPort: "24454" }] });
  });

  it("is taken when a program of the host has it", async () => {
    const { host, probe } = setup();
    probe.start.mockRejectedValue(
      dockerError("driver failed programming external connectivity: listen udp4 0.0.0.0:24454: bind: address already in use"),
    );
    expect(await host.ports.check(24454, udp)).toEqual({ status: "taken", by: "listener" });
  });

  it("is tried over UDP where no container can be used: what listens over TCP does not count", async () => {
    const { host } = setup(async () => null);
    pkg.checkPortAvailable.mockResolvedValue(false);
    const other = dgram.createSocket("udp4");
    const port = await new Promise<number>((resolve, reject) => {
      other.once("error", reject);
      other.bind(0, "0.0.0.0", () => resolve(other.address().port));
    });
    expect(await host.ports.check(port, udp)).toEqual({ status: "taken", by: "listener" });
    await new Promise<void>((resolve) => other.close(() => resolve()));
    expect(await host.ports.check(port, udp)).toEqual({ status: "free" });
    expect(pkg.checkPortAvailable).not.toHaveBeenCalled();

    // Docker cannot be asked at all: still what this program sees itself, over UDP.
    pkg.listContainers.mockRejectedValue(new Error("connect ECONNREFUSED"));
    expect(await host.ports.check(port, udp)).toEqual({ status: "unknown", reason: "connect ECONNREFUSED" });
    expect(pkg.checkPortAvailable).not.toHaveBeenCalled();
  });

  it("is of no other protocol", async () => {
    const { host } = setup();
    await expect(host.ports.check(24454, { protocol: "sctp" as never })).rejects.toThrow("Not a port's protocol");
  });
});

describe("the probe by itself", () => {
  it("gives up after a while, says so, and takes its container away", async () => {
    const { docker, probe } = fakeDocker();
    probe.start.mockReturnValue(new Promise(() => {}));

    const answer = await publishProbe(docker as never, 25565, { image: IMAGE, timeoutMs: 20 });

    expect(answer).toMatchObject({ status: "unknown", reason: expect.stringContaining("in time") });
    expect(probe.remove).toHaveBeenCalledWith({ force: true });
  });

  it("uses the name and the command it is given", async () => {
    const { docker, created } = fakeDocker();

    await publishProbe(docker as never, 25565, {
      image: "nodes-test-image",
      command: ["true"],
      namePrefix: "nodes-test-probe-",
    });

    expect(created[0].name).toMatch(/^nodes-test-probe-25565-[0-9a-f]{8}$/);
    expect(created[0].Entrypoint).toEqual(["true"]);
    expect(created[0].Image).toBe("nodes-test-image");
  });

  it("does not fail when its container cannot be taken away", async () => {
    const { docker, probe } = fakeDocker();
    probe.start.mockRejectedValue(dockerError("Bind for 0.0.0.0:25565 failed: port is already allocated"));
    probe.remove.mockRejectedValue(dockerError("removal of container x is already in progress", 409));

    expect(await publishProbe(docker as never, 25565, { image: IMAGE })).toEqual({ status: "taken" });
  });
});

describe("the container this program runs in", () => {
  const mountinfo = [
    "1213 1085 0:95 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
    `1220 1206 8:48 /data/docker/containers/${ID}/resolv.conf /etc/resolv.conf rw,relatime - ext4 /dev/sdd rw`,
    `1221 1206 8:48 /data/docker/containers/${ID}/hostname /etc/hostname rw,relatime - ext4 /dev/sdd rw`,
  ].join("\n");

  it("is named by the files Docker mounts into every container", () => {
    expect(containerIdCandidates({ mountinfo, hostname: "panel" })).toEqual([ID]);
  });

  it("is named by its host name, which Docker sets to the start of its id", () => {
    expect(containerIdCandidates({ mountinfo: null, hostname: "0a1b2c3d4e5f" })).toEqual([
      "0a1b2c3d4e5f",
    ]);
    expect(containerIdCandidates({ mountinfo, hostname: "0a1b2c3d4e5f" })).toEqual([
      ID,
      "0a1b2c3d4e5f",
    ]);
  });

  it("is none when nothing points to one", () => {
    expect(containerIdCandidates({ mountinfo: null, hostname: "DESKTOP-4F2A" })).toEqual([]);
    expect(containerIdCandidates({ mountinfo: "22 1 0:21 / / rw - ext4 /dev/sda1 rw", hostname: "fv-az123-456" })).toEqual([]);
    // Too short to be the start of an id, though it is made of the right letters.
    expect(containerIdCandidates({ mountinfo: null, hostname: "cafe" })).toEqual([]);
  });

  function dockerWith(containers: Record<string, { Id: string; Image: string }>) {
    const inspect = vi.fn(async (id: string) => {
      const found = containers[id];
      if (!found) throw dockerError(`No such container: ${id}`, 404);
      return found;
    });
    return {
      inspect,
      docker: { getContainer: vi.fn((id: string) => ({ inspect: () => inspect(id) })) },
    };
  }

  it("has an image, and that is the one a probe can use without a pull", async () => {
    const { docker } = dockerWith({ [ID]: { Id: ID, Image: IMAGE } });

    expect(await ownImage(docker as never, { mountinfo, hostname: "panel" })).toBe(IMAGE);
  });

  it("is looked for under every name it may have", async () => {
    const { docker, inspect } = dockerWith({ "0a1b2c3d4e5f": { Id: `0a1b2c3d4e5f${"0".repeat(52)}`, Image: IMAGE } });

    expect(await ownImage(docker as never, { mountinfo, hostname: "0a1b2c3d4e5f" })).toBe(IMAGE);
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("is not a container that only happens to be called like this machine", async () => {
    const { docker } = dockerWith({ "0a1b2c3d4e5f": { Id: OTHER_ID, Image: "sha256:someone-elses" } });

    expect(await ownImage(docker as never, { mountinfo: null, hostname: "0a1b2c3d4e5f" })).toBeNull();
  });

  it("is none when Docker knows no such container", async () => {
    const { docker } = dockerWith({});

    expect(await ownImage(docker as never, { mountinfo, hostname: "0a1b2c3d4e5f" })).toBeNull();
  });

  it("is not looked for in Docker when nothing points to one", async () => {
    const { docker, inspect } = dockerWith({});

    expect(await ownImage(docker as never, { mountinfo: null, hostname: "DESKTOP-4F2A" })).toBeNull();
    expect(inspect).not.toHaveBeenCalled();
  });

  it("cannot be told when Docker fails to answer", async () => {
    const docker = {
      getContainer: () => ({
        inspect: async () => {
          throw dockerError("socket hang up");
        },
      }),
    };

    await expect(ownImage(docker as never, { mountinfo, hostname: "panel" })).rejects.toThrow("socket hang up");
  });

  it("is found out once: it does not change while the program runs", async () => {
    const { docker, inspect } = dockerWith({ [ID]: { Id: ID, Image: IMAGE } });
    const probe = createOwnImageProbe(async () => ({ mountinfo, hostname: "panel" }));

    expect(await probe.image(docker as never)).toBe(IMAGE);
    expect(await probe.image(docker as never)).toBe(IMAGE);
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it("is asked for again after Docker failed to answer", async () => {
    const inspect = vi
      .fn()
      .mockRejectedValueOnce(dockerError("socket hang up"))
      .mockResolvedValue({ Id: ID, Image: IMAGE });
    const docker = { getContainer: () => ({ inspect }) };
    const probe = createOwnImageProbe(async () => ({ mountinfo, hostname: "panel" }));

    await expect(probe.image(docker as never)).rejects.toThrow("socket hang up");
    expect(await probe.image(docker as never)).toBe(IMAGE);
  });
});

describe("probes a check left behind (the program stopped in the middle of one)", () => {
  /** A Docker that lists `listed` (as its API names them) and removes them on request. */
  function leftovers(listed: { Id: string; Names: string[]; Labels: Record<string, string> }[]) {
    const removed: string[] = [];
    const docker = {
      listContainers: vi.fn(async () => listed),
      getContainer: vi.fn((id: string) => ({
        remove: vi.fn(async () => {
          if (id === "gone") throw dockerError("No such container: gone", 404);
          removed.push(id);
        }),
      })),
      createContainer: vi.fn(),
    };
    return { docker, removed };
  }

  const probeLeft = (id: string, name = `aethera-port-probe-25565-${id}`) => ({
    Id: id,
    Names: [`/${name}`],
    Labels: { "aethera.port-probe": "25565" },
  });

  it("are removed: each container with the probe's label and name, and nothing else", async () => {
    const { removeLeftoverProbes } = await import("@/host/local/port-probe");
    const { docker, removed } = leftovers([
      probeLeft("p1"),
      probeLeft("p2"),
      // Named like one, but without the label: not the panel's to remove.
      { Id: "lookalike", Names: ["/aethera-port-probe-1-x"], Labels: {} },
      // The label, but another name.
      { Id: "server", Names: ["/aethera-mc-proj-survival"], Labels: { "aethera.port-probe": "1" } },
    ]);

    expect(await removeLeftoverProbes(docker as never)).toBe(2);
    expect(removed).toEqual(["p1", "p2"]);
    // Docker was asked for the probes by their label.
    expect(docker.listContainers).toHaveBeenCalledWith({ all: true, filters: { label: ["aethera.port-probe"] } });
  });

  it("are counted only when removed: one Docker removed meanwhile is no failure", async () => {
    const { removeLeftoverProbes } = await import("@/host/local/port-probe");
    const { docker, removed } = leftovers([probeLeft("gone"), probeLeft("p1")]);

    expect(await removeLeftoverProbes(docker as never)).toBe(1);
    expect(removed).toEqual(["p1"]);
  });

  it("are left alone while a check of this process uses one", async () => {
    const { removeLeftoverProbes } = await import("@/host/local/port-probe");
    // A check whose container is being made right now.
    const making = deferred<{ start: () => Promise<void>; wait: () => Promise<unknown>; remove: () => Promise<void> }>();
    const fake = fakeDocker();
    fake.docker.createContainer.mockImplementation(async (config: CreatedConfig) => {
      fake.created.push(config);
      return making.promise as never;
    });
    const checking = publishProbe(fake.docker as never, 25565, { image: IMAGE });
    await vi.waitFor(() => expect(fake.created).toHaveLength(1));
    const name = fake.created[0].name;

    const { docker, removed } = leftovers([probeLeft("mine", name), probeLeft("p1")]);
    expect(await removeLeftoverProbes(docker as never)).toBe(1);
    expect(removed).toEqual(["p1"]);

    making.resolve(fake.probe as never);
    expect(await checking).toEqual({ status: "free" });
    // Its check is over: now it would be one left behind.
    const after = leftovers([probeLeft("mine", name)]);
    expect(await removeLeftoverProbes(after.docker as never)).toBe(1);
  });

  it("are removed by the host with the name its probes have", async () => {
    const fake = fakeDocker();
    const { docker, removed } = leftovers([
      probeLeft("p1", "nodes-test-probe-25565-a"),
      probeLeft("p2", "aethera-port-probe-25565-b"),
    ]);
    const host = createLocalHost({
      docker: { getDockerClient: vi.fn(async () => ({ ...fake.docker, ...docker })) as never, getOrchestrator: vi.fn() as never },
      storage: {} as never,
      portProbe: { image: async () => IMAGE, namePrefix: "nodes-test-probe-" },
    });

    expect(await host.ports.removeLeftovers()).toBe(1);
    expect(removed).toEqual(["p1"]);
  });

  it("are looked for when a runner starts; a Docker that fails is said, and the runner goes on", async () => {
    const { removeLeftoverProbes } = await import("@/host/runner/sweep");
    const lines: string[] = [];

    await removeLeftoverProbes({ removeLeftovers: async () => 2 }, (line) => lines.push(line));
    await removeLeftoverProbes({ removeLeftovers: async () => 0 }, (line) => lines.push(line));
    await removeLeftoverProbes(
      { removeLeftovers: async () => Promise.reject(new Error("connect ENOENT /var/run/docker.sock")) },
      (line) => lines.push(line),
    );

    expect(lines).toEqual([
      "[aethera] Removed 2 port probe(s) left by a check that did not end.",
      "[aethera] Removing left-over port probes failed: connect ENOENT /var/run/docker.sock",
    ]);
  });
});
