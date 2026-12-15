import { describe, it, expect, beforeAll, afterAll } from "vitest";
import dgram from "node:dgram";
import net from "node:net";
import { createClient, imageExists } from "@pruefertit/docker-orchestrator";
import { createLocalHost } from "@/host/local";
import { createOwnImageProbe, PROBE_LABEL, publishProbe } from "@/host/local/port-probe";

// The port check against a real Docker. Not part of the normal run: it
// starts containers. Run it with
//
//   NODES_TEST_DOCKER=1 npx vitest run src/__tests__/host/port-probe.docker.test.ts
//
// It pulls nothing: NODES_TEST_IMAGE (default node:22-alpine) must be on the
// machine and have `node` in it. Every container it makes is named
// nodes-test-… and is removed again.
//
// Two of the tests need more than a Docker to talk to:
//
//   - NODES_TEST_HOST_NETWORK=1 says that this process shares the network of
//     the machine Docker runs on (it runs on a Linux host itself, or in a
//     container with --network host). Only then can it be the "other program
//     of the host" that holds a port. On Docker Desktop the host of Docker is
//     a virtual machine, and a program of Windows or macOS is not in it.
//   - The test of the program's own image runs when this process is in a
//     container that has the Docker socket.

const ENABLED = !!process.env.NODES_TEST_DOCKER;
const IMAGE = process.env.NODES_TEST_IMAGE ?? "node:22-alpine";
const SOCKET =
  process.env.NODES_TEST_DOCKER_SOCKET ??
  (process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock");
const PROBE_PREFIX = "nodes-test-probe-";
const SHARES_HOST_NETWORK = process.env.NODES_TEST_HOST_NETWORK === "1";

type Docker = Awaited<ReturnType<typeof createClient>>["docker"];

/** A port nothing has right now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "0.0.0.0", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function listenOn(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(port, "0.0.0.0", () => resolve(server));
  });
}

describe.skipIf(!ENABLED)("the port check against a real Docker", () => {
  let docker: Docker;
  let host: ReturnType<typeof createLocalHost>;
  const made: string[] = [];

  async function namesStartingWith(prefix: string): Promise<string[]> {
    const all: { Names: string[] }[] = await docker.listContainers({ all: true });
    return all
      .flatMap((c) => c.Names)
      .map((name) => name.replace(/^\//, ""))
      .filter((name) => name.startsWith(prefix));
  }

  /** A container that publishes the port and stays. */
  async function holder(port: number, protocol = "tcp"): Promise<{ id: string; name: string }> {
    const name = `nodes-test-holder-${port}-${protocol}`;
    const container = await docker.createContainer({
      name,
      Image: IMAGE,
      Entrypoint: ["node", "-e", "setTimeout(() => {}, 120000)"],
      Cmd: [],
      ExposedPorts: { [`${port}/${protocol}`]: {} },
      HostConfig: {
        PortBindings: { [`${port}/${protocol}`]: [{ HostPort: String(port) }] },
        AutoRemove: true,
      },
    });
    made.push(container.id);
    await container.start();
    return { id: container.id, name };
  }

  beforeAll(async () => {
    ({ docker } = await createClient({ socketPath: SOCKET }));
    if (!(await imageExists(docker, IMAGE))) {
      throw new Error(`The image ${IMAGE} is not on this machine, and this test pulls nothing`);
    }
    host = createLocalHost({
      docker: {
        getDockerClient: (async () => docker) as never,
        getOrchestrator: (async () => {
          throw new Error("not used");
        }) as never,
      },
      storage: {} as never,
      portProbe: { image: async () => IMAGE, namePrefix: PROBE_PREFIX },
    });
  }, 30_000);

  afterAll(async () => {
    for (const id of made) {
      await docker
        .getContainer(id)
        .remove({ force: true })
        .catch(() => {});
    }
  }, 60_000);

  it("says a free port is free, and leaves no container behind", async () => {
    const port = await freePort();

    expect(await host.ports.check(port)).toEqual({ status: "free" });
    expect(await namesStartingWith(PROBE_PREFIX)).toEqual([]);

    // And again: the first probe is gone, the port is not held by it.
    expect(await host.ports.check(port)).toEqual({ status: "free" });
  }, 60_000);

  it.skipIf(!SHARES_HOST_NETWORK)("says a port is taken that a program of the host listens on", async () => {
    const port = await freePort();
    const server = await listenOn(port);
    try {
      expect(await host.ports.check(port)).toEqual({ status: "taken", by: "listener" });
      expect(await namesStartingWith(PROBE_PREFIX)).toEqual([]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, 60_000);

  it("says a port is taken that another container publishes, and names it", async () => {
    const port = await freePort();
    const other = await holder(port);

    expect(await host.ports.check(port)).toEqual({
      status: "taken",
      by: "container",
      container: other.name,
    });
    // The probe by itself, without the container list before it, agrees.
    expect(await publishProbe(docker, port, { image: IMAGE, namePrefix: PROBE_PREFIX })).toEqual({
      status: "taken",
    });
    expect(await namesStartingWith(PROBE_PREFIX)).toEqual([]);

    // For the server whose own container that is, the port is its own.
    expect(await host.ports.check(port, { ignoreContainerId: other.id })).toEqual({
      status: "free",
    });
  }, 60_000);

  it("asks for the port over UDP apart from the one of the same number over TCP", async () => {
    const port = await freePort();
    const other = await holder(port, "udp");

    expect(await host.ports.check(port, { protocol: "udp" })).toEqual({
      status: "taken",
      by: "container",
      container: other.name,
    });
    // The probe by itself agrees, and over TCP the number is free.
    const probe = { image: IMAGE, namePrefix: PROBE_PREFIX };
    expect(await publishProbe(docker, port, { ...probe, protocol: "udp" })).toEqual({ status: "taken" });
    expect(await host.ports.check(port)).toEqual({ status: "free" });
    expect(await namesStartingWith(PROBE_PREFIX)).toEqual([]);
  }, 60_000);

  it.skipIf(!SHARES_HOST_NETWORK)("says a port over UDP is taken that a program of the host has", async () => {
    const socket = dgram.createSocket("udp4");
    const port = await new Promise<number>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, "0.0.0.0", () => resolve(socket.address().port));
    });
    try {
      expect(await host.ports.check(port, { protocol: "udp" })).toEqual({ status: "taken", by: "listener" });
    } finally {
      await new Promise<void>((resolve) => socket.close(() => resolve()));
    }
    expect(await host.ports.check(port, { protocol: "udp" })).toEqual({ status: "free" });
  }, 60_000);

  it("finds the image of the container it runs in, and can probe with it", async (context) => {
    const image = await createOwnImageProbe().image(docker);
    // Not in a container: nothing to find, and nothing is asked of Docker.
    if (image === null) return context.skip();

    expect(image).toMatch(/^sha256:[0-9a-f]{64}$/);
    const port = await freePort();
    expect(await publishProbe(docker, port, { image, namePrefix: PROBE_PREFIX })).toEqual({
      status: "free",
    });
    expect(await namesStartingWith(PROBE_PREFIX)).toEqual([]);
  }, 60_000);

  it("answers two checks of the same port at once without the one seeing the other", async () => {
    const port = await freePort();

    const answers = await Promise.all([host.ports.check(port), host.ports.check(port)]);

    expect(answers).toEqual([{ status: "free" }, { status: "free" }]);
    expect(await namesStartingWith(PROBE_PREFIX)).toEqual([]);
  }, 60_000);

  it("removes the probes a check left when its program stopped in the middle, and nothing else", async () => {
    const port = await freePort();
    // What a program that stopped between the create and the remove leaves:
    // a probe that was made and never started, and one that runs.
    const left = async (name: string, labels: Record<string, string>, started: boolean) => {
      const container = await docker.createContainer({
        name,
        Image: IMAGE,
        Labels: labels,
        Entrypoint: ["node", "-e", "setTimeout(() => {}, 120000)"],
        Cmd: [],
      });
      made.push(container.id);
      if (started) await container.start();
      return container.id;
    };
    await left(`${PROBE_PREFIX}${port}-made`, { [PROBE_LABEL]: String(port) }, false);
    await left(`${PROBE_PREFIX}${port}-running`, { [PROBE_LABEL]: String(port) }, true);
    // Not a probe: the label without the probe's name, the name without the label.
    const other = await left(`nodes-test-other-${port}`, { [PROBE_LABEL]: String(port) }, false);
    const lookalike = await left(`${PROBE_PREFIX}${port}-lookalike`, {}, false);

    expect(await host.ports.removeLeftovers()).toBe(2);

    expect((await namesStartingWith(PROBE_PREFIX)).sort()).toEqual([`${PROBE_PREFIX}${port}-lookalike`]);
    expect(await namesStartingWith(`nodes-test-other-${port}`)).toEqual([`nodes-test-other-${port}`]);
    for (const id of [other, lookalike]) await docker.getContainer(id).remove({ force: true });
    // A check after it works as before.
    expect(await host.ports.check(port)).toEqual({ status: "free" });
  }, 60_000);
});
