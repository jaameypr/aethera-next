import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { createRoutingDocker } from "@/host/routing/docker";
import type { DockerClient } from "@/host/local/docker-client";

// The routing's one Docker adapter against a stand-in for dockerode: what it
// reads out of Docker's answers and which bodies it sends. The real daemon is
// the node1 test's (routing-node1.docker.test.ts).

// The orchestrator's pull, watched: the router's image goes the way every other image does.
const orchestrator = vi.hoisted(() => ({ pullImage: null as unknown as ReturnType<typeof vi.fn> }));
vi.mock("@pruefertit/docker-orchestrator", async (importOriginal) => {
  const real = await importOriginal<typeof import("@pruefertit/docker-orchestrator")>();
  orchestrator.pullImage = vi.fn(real.pullImage);
  return { ...real, pullImage: orchestrator.pullImage };
});

const notFound = () => Object.assign(new Error("no such object"), { statusCode: 404 });

function frame(stream: 1 | 2, text: string): Buffer {
  const body = Buffer.from(text, "utf-8");
  const head = Buffer.alloc(8);
  head[0] = stream;
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the routing's Docker adapter", () => {
  it("reads a container's name, state, image, labels, environment and addresses; null for one that is not there", async () => {
    const inspect = vi.fn(async () => ({
      Id: "abc",
      Name: "/aethera-mc-p1-alpha",
      State: { Running: true, Status: "running", StartedAt: "2026-12-10T10:00:00.5Z" },
      Config: { Image: "itzg/minecraft-server:java21", Labels: { "aethera.type": "minecraft" }, Env: ["SERVER_PORT=25570"] },
      NetworkSettings: { Networks: { "aethera-route-p1": { IPAddress: "10.213.0.130" }, odd: {} } },
      HostConfig: { Binds: ["/srv/aethera/.aethera-router/routes:/routes:ro"] },
    }));
    const client = { getContainer: vi.fn(() => ({ inspect })) } as unknown as DockerClient;
    const docker = createRoutingDocker(client);
    expect(await docker.inspectContainer("aethera-mc-p1-alpha")).toEqual({
      id: "abc",
      name: "aethera-mc-p1-alpha",
      running: true,
      status: "running",
      startedAt: "2026-12-10T10:00:00.5Z",
      image: "itzg/minecraft-server:java21",
      labels: { "aethera.type": "minecraft" },
      env: ["SERVER_PORT=25570"],
      networks: { "aethera-route-p1": { ip: "10.213.0.130" }, odd: { ip: "" } },
      binds: ["/srv/aethera/.aethera-router/routes:/routes:ro"],
    });

    inspect.mockResolvedValueOnce({ Id: "x", Name: "/x", State: { Running: false, Status: "created", StartedAt: "0001-01-01T00:00:00Z" } } as never);
    expect(await docker.inspectContainer("x")).toMatchObject({ running: false, status: "created", startedAt: null, labels: {}, env: [], networks: {}, binds: [] });

    inspect.mockRejectedValueOnce(notFound());
    expect(await docker.inspectContainer("gone")).toBeNull();
    inspect.mockRejectedValueOnce(new Error("daemon away"));
    await expect(docker.inspectContainer("x")).rejects.toThrow("daemon away");
  });

  it("gives the id of a container it makes, and starts, removes and signals the one it is given by id (#92 review)", async () => {
    const created = vi.fn(async () => ({ id: "f00d" }));
    const one = { start: vi.fn(async () => {}), remove: vi.fn(async () => {}), kill: vi.fn(async () => {}) };
    const getContainer = vi.fn(() => one);
    const docker = createRoutingDocker({ createContainer: created, getContainer } as unknown as DockerClient);
    expect(await docker.createContainer("aethera-router", { Image: "i" })).toBe("f00d");
    expect(created).toHaveBeenCalledWith({ Image: "i", name: "aethera-router" });
    await docker.start("f00d");
    await docker.remove("f00d");
    await docker.kill("f00d", "HUP");
    expect(getContainer.mock.calls).toEqual([["f00d"], ["f00d"], ["f00d"]]);
    expect(one.kill).toHaveBeenCalledWith({ signal: "HUP" });
    expect(one.remove).toHaveBeenCalledWith({ force: true });
  });

  it("lists networks with their labels and IPv4 and IPv6 subnets", async () => {
    const client = {
      listNetworks: vi.fn(async () => [
        { Name: "aethera-route-p1", Labels: { "aethera.type": "route-net" }, IPAM: { Config: [{ Subnet: "10.213.0.0/24" }, { Subnet: "fd00::/64" }, {}] } },
        { Name: "none" },
      ]),
    } as unknown as DockerClient;
    expect(await createRoutingDocker(client).listNetworks()).toEqual([
      { name: "aethera-route-p1", labels: { "aethera.type": "route-net" }, subnets: ["10.213.0.0/24", "fd00::/64"] },
      { name: "none", labels: {}, subnets: [] },
    ]);
  });

  it("says the machine's own IPv4 address on Docker's default bridge, and nothing else for it (#64)", async () => {
    const inspect = vi.fn();
    const getNetwork = vi.fn(() => ({ inspect }));
    const docker = createRoutingDocker({ getNetwork } as unknown as DockerClient);
    const bridge = (...gateways: (string | undefined)[]) => ({ Driver: "bridge", IPAM: { Config: gateways.map((Gateway) => ({ Gateway })) } });

    inspect.mockResolvedValueOnce(bridge("172.17.0.1"));
    expect(await docker.bridgeGateway()).toBe("172.17.0.1");
    expect(getNetwork).toHaveBeenCalledWith("bridge");
    inspect.mockResolvedValueOnce(bridge("fd00::1", undefined, "10.9.0.1"));
    expect(await docker.bridgeGateway()).toBe("10.9.0.1");

    for (const none of [bridge("fd00::1"), bridge("127.0.0.1"), bridge("0.0.0.0"), bridge("evil.example"), bridge(), { Driver: "bridge", IPAM: { Config: null } }, { ...bridge("172.17.0.1"), Driver: "macvlan" }]) {
      inspect.mockResolvedValueOnce(none);
      expect(await docker.bridgeGateway()).toBeNull();
    }
    // A daemon with `"bridge": "none"` has no such network.
    inspect.mockRejectedValueOnce(notFound());
    expect(await docker.bridgeGateway()).toBeNull();
    inspect.mockRejectedValueOnce(new Error("daemon away"));
    await expect(docker.bridgeGateway()).rejects.toThrow("daemon away");
  });

  it("creates a project network with its range, gateway and address range, and the router's from Docker's pool", async () => {
    const createNetwork = vi.fn(async () => ({}));
    const docker = createRoutingDocker({ createNetwork } as unknown as DockerClient);
    await docker.createNetwork({
      name: "aethera-route-p1",
      labels: { "aethera.type": "route-net", "aethera.project": "p1" },
      subnet: "10.213.0.0/24",
      gateway: "10.213.0.1",
      ipRange: "10.213.0.128/25",
    });
    await docker.createNetwork({ name: "aethera-router-net", labels: { "aethera.type": "router-net" }, bridge: "br-aethera-rt" });
    expect(createNetwork.mock.calls).toEqual([
      [
        {
          Name: "aethera-route-p1",
          Driver: "bridge",
          Labels: { "aethera.type": "route-net", "aethera.project": "p1" },
          IPAM: { Driver: "default", Config: [{ Subnet: "10.213.0.0/24", Gateway: "10.213.0.1", IPRange: "10.213.0.128/25" }] },
        },
      ],
      [
        {
          Name: "aethera-router-net",
          Driver: "bridge",
          Labels: { "aethera.type": "router-net" },
          Options: { "com.docker.network.bridge.name": "br-aethera-rt" },
        },
      ],
    ]);
  });

  it("connects at a fixed address with a gateway priority, and lists who is on a network, stopped ones too", async () => {
    const connect = vi.fn(async () => undefined);
    const listContainers = vi.fn(async () => [{ Names: ["/aethera-router"] }, { Names: ["/aethera-mc-p1-a"] }, {}]);
    const docker = createRoutingDocker({ getNetwork: vi.fn(() => ({ connect })), listContainers } as unknown as DockerClient);
    await docker.connect("aethera-route-p1", "aethera-router", { ip: "10.213.0.2" });
    await docker.connect("aethera-router-net", "aethera-router", { gwPriority: 1 });
    await docker.connect("aethera-route-p2", "aethera-router");
    expect(connect.mock.calls).toEqual([
      [{ Container: "aethera-router", EndpointConfig: { IPAMConfig: { IPv4Address: "10.213.0.2" } } }],
      [{ Container: "aethera-router", EndpointConfig: { GwPriority: 1 } }],
      [{ Container: "aethera-router" }],
    ]);
    expect(await docker.containersOn("aethera-route-p1")).toEqual(["aethera-router", "aethera-mc-p1-a"]);
    expect(listContainers).toHaveBeenCalledWith({ all: true, filters: { network: ["aethera-route-p1"] } });
  });

  it("reads log lines out of Docker's frames, and plain text from a container with a terminal", async () => {
    const logs = vi.fn();
    const docker = createRoutingDocker({ getContainer: vi.fn(() => ({ logs })) } as unknown as DockerClient);
    logs.mockResolvedValueOnce(Buffer.concat([frame(1, "one\ntw"), frame(2, "o\r\n"), frame(1, "\nthree\n")]));
    expect(await docker.logs("aethera-router", 20)).toEqual(["one", "two", "three"]);
    logs.mockResolvedValueOnce(Buffer.from("plain\nlines\n"));
    expect(await docker.logs("aethera-router", 20)).toEqual(["plain", "lines"]);
    expect(logs).toHaveBeenCalledWith({ stdout: true, stderr: true, tail: 20, follow: false });
  });

  it("follows create and destroy events, a line split across pieces too", async () => {
    const stream = new PassThrough();
    const getEvents = vi.fn(async () => stream);
    const docker = createRoutingDocker({ getEvents } as unknown as DockerClient);
    const seen: unknown[] = [];
    const stop = docker.events((e) => seen.push(e));
    await vi.waitFor(() => expect(getEvents).toHaveBeenCalledTimes(1));
    expect(getEvents).toHaveBeenCalledWith({ filters: { type: ["container"], event: ["create", "destroy"] } });

    stream.write('{"Action":"create","Actor":{"Attributes":{"aethera.type":"minecraft"}}}\n{"Action":"des');
    stream.write('troy","Actor":{"Attributes":{}}}\n{"Action":"start"}\nnot json\n');
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([
      { action: "create", labels: { "aethera.type": "minecraft" } },
      { action: "destroy", labels: {} },
    ]);
    stop();
  });

  it("opens the event stream again after it ended (a Docker restart), and not after it was stopped", async () => {
    vi.useFakeTimers();
    const streams: PassThrough[] = [];
    const getEvents = vi.fn(async () => {
      const stream = new PassThrough();
      streams.push(stream);
      return stream;
    });
    const docker = createRoutingDocker({ getEvents } as unknown as DockerClient);
    const seen: unknown[] = [];
    const stop = docker.events((e) => seen.push(e));
    await vi.advanceTimersByTimeAsync(0);
    expect(getEvents).toHaveBeenCalledTimes(1);

    streams[0].end();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getEvents).toHaveBeenCalledTimes(2);
    streams[1].write('{"Action":"create","Actor":{"Attributes":{"aethera.type":"minecraft"}}}\n');
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toHaveLength(1);

    // A stream that cannot be opened is tried again as well.
    getEvents.mockRejectedValueOnce(new Error("daemon away"));
    streams[1].destroy(new Error("connection reset"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getEvents).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getEvents).toHaveBeenCalledTimes(4);

    stop();
    streams.at(-1)!.end();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getEvents).toHaveBeenCalledTimes(4);
  });

  it("says each time the event stream is open, the first time and after each Docker restart, not after a failed open (#92)", async () => {
    vi.useFakeTimers();
    const streams: PassThrough[] = [];
    const getEvents = vi.fn(async () => {
      const stream = new PassThrough();
      streams.push(stream);
      return stream;
    });
    const docker = createRoutingDocker({ getEvents } as unknown as DockerClient);
    const opened = vi.fn();
    const stop = docker.events(() => {}, opened);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveBeenCalledTimes(1);

    // Docker restarted: the stream ends and is opened again; what came meanwhile gave no event.
    streams[0].end();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getEvents).toHaveBeenCalledTimes(2);
    expect(opened).toHaveBeenCalledTimes(2);

    // Not while Docker does not answer: only once a stream is open.
    getEvents.mockRejectedValueOnce(new Error("daemon away"));
    streams[1].destroy(new Error("connection reset"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getEvents).toHaveBeenCalledTimes(3);
    expect(opened).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(opened).toHaveBeenCalledTimes(3);

    // A follower whose own call fails does not make a second stream: it is logged.
    stop();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing = docker.events(
        () => {},
        () => {
          throw new Error("the follower's own failure");
        },
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getEvents).toHaveBeenCalledTimes(5);
      expect(errors).toHaveBeenCalledTimes(1);
      failing();
    } finally {
      errors.mockRestore();
    }
  });

  it("pulls the router's image through the orchestrator's pullImage, as every other image (#92)", async () => {
    const progress = {};
    const pull = vi.fn(async () => progress);
    const followProgress = vi.fn((_stream: unknown, done: (err: unknown) => void) => done(null));
    const client = { pull, modem: { followProgress } } as unknown as DockerClient;
    await createRoutingDocker(client).pull("itzg/mc-router:1.57.3@sha256:" + "0".repeat(64));
    expect(orchestrator.pullImage).toHaveBeenCalledWith(client, "itzg/mc-router:1.57.3@sha256:" + "0".repeat(64));
    expect(pull).toHaveBeenCalledTimes(1);
    expect(followProgress.mock.calls[0][0]).toBe(progress);

    // A failed pull is the orchestrator's error, with the image's name.
    pull.mockRejectedValueOnce(Object.assign(new Error("pull access denied"), { statusCode: 404 }));
    await expect(createRoutingDocker(client).pull("itzg/mc-router:x")).rejects.toMatchObject({
      code: "IMAGE_NOT_FOUND",
      message: "Image not found: itzg/mc-router:x",
    });
  });
});
