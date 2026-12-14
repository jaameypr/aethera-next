import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ROUTER_IMAGE,
  assertDockerForRouting,
  attachRouter,
  ensureRouter,
  readRouter,
  recreateRouter,
  reloadRouter,
  removeRouter,
  routerCreateBody,
  routerImage,
  type RouterSetup,
} from "@/host/routing/router";
import { FakeRoutingDocker } from "./fixtures/fake-routing-docker";

const setup: RouterSetup = { dataDir: "/srv/aethera", hostId: "host-1", image: ROUTER_IMAGE };
const ours = { "aethera.type": "router", "aethera.host": "host-1" };

describe("router container", () => {
  it("creates the router with exactly this body", async () => {
    const docker = new FakeRoutingDocker();
    let body: Record<string, unknown> | null = null;
    const create = docker.createContainer.bind(docker);
    docker.createContainer = async (name, b) => {
      body = b;
      await create(name, b);
    };
    const run = await ensureRouter(docker, setup);
    const hash = createHash("sha256")
      .update(
        JSON.stringify({
          User: "65532:65532",
          Env: ["ROUTES_CONFIG=/routes/routes.json", "CONNECTION_RATE_LIMIT=200"],
          Labels: { "aethera.type": "router", "aethera.host": "host-1" },
          ExposedPorts: { "25565/tcp": {} },
          HostConfig: expectedHostConfig(),
          NetworkingConfig: { EndpointsConfig: { "aethera-router-net": { GwPriority: 1 } } },
        }),
      )
      .digest("hex");
    expect(body).toEqual({
      Image: ROUTER_IMAGE,
      User: "65532:65532",
      Env: ["ROUTES_CONFIG=/routes/routes.json", "CONNECTION_RATE_LIMIT=200"],
      Labels: { "aethera.type": "router", "aethera.host": "host-1", "aethera.router.config": hash },
      ExposedPorts: { "25565/tcp": {} },
      HostConfig: expectedHostConfig(),
      NetworkingConfig: { EndpointsConfig: { "aethera-router-net": { GwPriority: 1 } } },
    });
    expect(body).toEqual(routerCreateBody(setup));
    expect(run.router).toBe("running");
    expect(run.current).toBe(true);
    expect(docker.calls).toContain(`pull ${ROUTER_IMAGE}`);
    expect(docker.networks.has("aethera-router-net")).toBe(true);
  });

  it("starts a stopped router and never recreates one that is there", async () => {
    const docker = new FakeRoutingDocker();
    docker.images.add(ROUTER_IMAGE);
    await ensureRouter(docker, setup);
    docker.containers.get("aethera-router")!.running = false;
    docker.containers.get("aethera-router")!.status = "exited";
    docker.calls.length = 0;
    const run = await ensureRouter(docker, setup);
    expect(run.router).toBe("running");
    expect(docker.calls.filter((c) => c.startsWith("createContainer"))).toHaveLength(0);
    expect(docker.calls.filter((c) => c.startsWith("pull"))).toHaveLength(0);
    expect(docker.calls).toContain("start aethera-router");
    await ensureRouter(docker, setup);
    expect(docker.calls.filter((c) => c.startsWith("createContainer"))).toHaveLength(0);
  });

  it("leaves a container named aethera-router that is not ours alone (name-taken)", async () => {
    const docker = new FakeRoutingDocker();
    docker.addContainer({ name: "aethera-router", labels: {} });
    expect((await ensureRouter(docker, setup)).router).toBe("name-taken");
    expect((await recreateRouter(docker, setup, [])).router).toBe("name-taken");
    expect((await readRouter(docker, setup)).router).toBe("name-taken");
    await removeRouter(docker);
    expect(docker.containers.has("aethera-router")).toBe(true);
    expect(docker.calls.filter((c) => /^(remove|start|createContainer)/.test(c))).toHaveLength(0);
  });

  it("waits when port 25565 is in use (waiting-port)", async () => {
    const docker = new FakeRoutingDocker();
    docker.images.add(ROUTER_IMAGE);
    docker.start = async () => {
      throw new Error("Bind for 0.0.0.0:25565 failed: port is already allocated");
    };
    expect((await ensureRouter(docker, setup)).router).toBe("waiting-port");
    docker.start = async () => {
      throw new Error("no such luck");
    };
    await expect(ensureRouter(docker, setup)).rejects.toThrow("no such luck");
  });

  it("says restarting with its last log lines", async () => {
    const docker = new FakeRoutingDocker();
    docker.addContainer({ name: "aethera-router", labels: ours, running: true, status: "restarting", image: ROUTER_IMAGE });
    docker.logs = async () => Array.from({ length: 30 }, (_, i) => `${i}`.padEnd(300, "x")) as never[];
    const run = await readRouter(docker, setup);
    expect(run.router).toBe("restarting");
    const lines = run.detail!.split("\n");
    expect(lines).toHaveLength(20);
    expect(lines.every((l) => l.length === 200)).toBe(true);
    expect(lines[0].startsWith("10")).toBe(true);
  });

  it("hands out its log lines with control and format characters made visible, as for a node", async () => {
    const docker = new FakeRoutingDocker();
    docker.addContainer({ name: "aethera-router", labels: ours, running: true, status: "restarting", image: ROUTER_IMAGE });
    docker.logs = async () => ["\u001b[31mred\u001b[0m\tserver=evil\u202egnp.\r", "plain ✓"] as never[];
    expect((await readRouter(docker, setup)).detail).toBe("?[31mred?[0m server=evil?gnp. \nplain ✓");
  });

  it("sends HUP only to our running router that has ROUTES_CONFIG", async () => {
    const docker = new FakeRoutingDocker();
    expect(await reloadRouter(docker, "host-1")).toBe(false);
    const env = ["ROUTES_CONFIG=/routes/routes.json"];
    docker.addContainer({ name: "aethera-router", labels: ours, running: false, env });
    expect(await reloadRouter(docker, "host-1")).toBe(false);
    docker.addContainer({ name: "aethera-router", labels: {}, running: true, env });
    expect(await reloadRouter(docker, "host-1")).toBe(false);
    docker.addContainer({ name: "aethera-router", labels: ours, running: true, env: [] });
    expect(await reloadRouter(docker, "host-1")).toBe(false);
    expect(docker.calls.filter((c) => c.startsWith("kill"))).toHaveLength(0);
    docker.addContainer({ name: "aethera-router", labels: ours, running: true, env });
    expect(await reloadRouter(docker, "host-1")).toBe(true);
    expect(docker.calls).toContain("kill aethera-router HUP");
  });

  it("takes over on purpose a router that another enrolment of this machine left: replaced at the next ensure, never reloaded or put on a network before (#92)", async () => {
    const docker = new FakeRoutingDocker();
    docker.images.add(ROUTER_IMAGE);
    const env = ["ROUTES_CONFIG=/routes/routes.json"];
    // What an earlier enrolment of this machine made: Aethera's label, another host's id, and the binds of its own data folder.
    const leftBehind = { "aethera.type": "router", "aethera.host": "65f0000000000000000000a1" };
    docker.addContainer({
      name: "aethera-router",
      labels: leftBehind,
      running: true,
      env,
      image: ROUTER_IMAGE,
      networks: { "aethera-router-net": { ip: "172.30.0.2" }, "aethera-route-a": { ip: "10.213.0.2" } },
    });
    const orphan = docker.containers.get("aethera-router")!;

    // Read: Aethera's router, not this host's settings (an update is ready); nothing is changed.
    expect(await readRouter(docker, setup)).toMatchObject({ router: "running", current: false });
    // Never told to read this host's file, nor put on this host's networks.
    expect(await reloadRouter(docker, "host-1")).toBe(false);
    await attachRouter(docker, "host-1", "aethera-route-b", "10.213.1.2");
    expect(docker.calls).toEqual([]);

    // The next ensure replaces it with this host's own: its labels, its data folder's routes.
    const run = await ensureRouter(docker, setup);
    expect(run).toMatchObject({ router: "running", current: true });
    expect(docker.calls.filter((c) => /^(remove|createContainer|start) /.test(c))).toEqual([
      "remove aethera-router",
      "createContainer aethera-router",
      "start aethera-router",
    ]);
    const now = docker.containers.get("aethera-router")!;
    expect(now).not.toBe(orphan);
    expect(now.labels).toMatchObject({ "aethera.type": "router", "aethera.host": "host-1" });
    // Then it is this host's: kept as it is, reloaded, put on networks.
    docker.calls.length = 0;
    await ensureRouter(docker, setup);
    expect(docker.calls.filter((c) => /^(remove|createContainer)/.test(c))).toEqual([]);
    docker.containers.get("aethera-router")!.env = env;
    expect(await reloadRouter(docker, "host-1")).toBe(true);
    await attachRouter(docker, "host-1", "aethera-route-b", "10.213.1.2");
    expect(docker.calls).toContain("connect aethera-route-b aethera-router");
  });

  it("removes a router another enrolment left when routing is turned off, and replaces it on a restart (#92)", async () => {
    const docker = new FakeRoutingDocker();
    docker.images.add(ROUTER_IMAGE);
    const leftBehind = { "aethera.type": "router", "aethera.host": "old-host" };
    docker.addContainer({ name: "aethera-router", labels: leftBehind, running: true, image: ROUTER_IMAGE });
    await removeRouter(docker);
    expect(docker.containers.has("aethera-router")).toBe(false);

    docker.addContainer({ name: "aethera-router", labels: leftBehind, running: true, image: ROUTER_IMAGE });
    expect((await recreateRouter(docker, setup, [])).router).toBe("running");
    expect(docker.containers.get("aethera-router")!.labels["aethera.host"]).toBe("host-1");
  });

  it("leaves the router that is there as it was when the image of this host's cannot be pulled (#92)", async () => {
    const docker = new FakeRoutingDocker();
    docker.pull = async () => {
      throw new Error("pull access denied");
    };
    const leftBehind = { "aethera.type": "router", "aethera.host": "old-host" };
    docker.addContainer({ name: "aethera-router", labels: leftBehind, running: true, image: "itzg/mc-router:older" });
    await expect(ensureRouter(docker, setup)).rejects.toThrow("pull access denied");
    await expect(recreateRouter(docker, setup, [])).rejects.toThrow("pull access denied");
    expect(docker.containers.get("aethera-router")).toMatchObject({ running: true, labels: leftBehind });
    // This host's own on a restart, the same.
    docker.addContainer({ name: "aethera-router", labels: ours, running: true, image: "itzg/mc-router:older" });
    await expect(recreateRouter(docker, setup, [])).rejects.toThrow("pull access denied");
    expect(docker.containers.get("aethera-router")).toMatchObject({ running: true, image: "itzg/mc-router:older" });
    expect(docker.calls.filter((c) => /^(remove|createContainer) /.test(c))).toEqual([]);
  });

  it("takes over on purpose the router network another enrolment left: it holds no setting of a host's own (#92)", async () => {
    const docker = new FakeRoutingDocker();
    docker.images.add(ROUTER_IMAGE);
    docker.addNetwork({ name: "aethera-router-net", labels: { "aethera.type": "router-net" }, subnets: ["172.30.0.0/16"] });
    expect((await ensureRouter(docker, setup)).router).toBe("running");
    expect(docker.calls.filter((c) => c.includes("Network"))).toEqual([]);
  });

  it("recreates on restart and puts it back on each project network at .2", async () => {
    const docker = new FakeRoutingDocker();
    docker.images.add(ROUTER_IMAGE);
    docker.addNetwork({ name: "aethera-route-a", labels: { "aethera.type": "route-net", "aethera.project": "a" }, subnets: ["10.213.0.0/24"] });
    await ensureRouter(docker, setup);
    docker.calls.length = 0;
    const run = await recreateRouter(docker, setup, [{ name: "aethera-route-a", router: "10.213.0.2" }]);
    expect(run.router).toBe("running");
    expect(docker.calls.indexOf("remove aethera-router")).toBeLessThan(docker.calls.indexOf("createContainer aethera-router"));
    expect(docker.containers.get("aethera-router")!.networks["aethera-route-a"]).toEqual({ ip: "10.213.0.2" });
    docker.calls.length = 0;
    await attachRouter(docker, "host-1", "aethera-route-a", "10.213.0.2");
    expect(docker.calls).toHaveLength(0);
    await attachRouter(docker, "host-1", "aethera-route-b", "10.213.1.2");
    expect(docker.calls).toEqual(["connect aethera-route-b aethera-router"]);
  });

  it("takes another registry's copy only with the same digest", () => {
    const digest = ROUTER_IMAGE.slice(ROUTER_IMAGE.indexOf("@"));
    expect(routerImage(env({}))).toBe(ROUTER_IMAGE);
    expect(routerImage(env({ AETHERA_ROUTER_IMAGE: `registry.local:5000/mc-router:1${digest}` }))).toBe(`registry.local:5000/mc-router:1${digest}`);
    expect(() => routerImage(env({ AETHERA_ROUTER_IMAGE: "registry.local:5000/mc-router:1@sha256:" + "0".repeat(64) }))).toThrow();
    expect(() => routerImage(env({ AETHERA_ROUTER_IMAGE: "itzg/mc-router:latest" }))).toThrow();
  });

  it("refuses Docker 27", async () => {
    const docker = new FakeRoutingDocker();
    docker.dockerVersion = "27.5.1";
    await expect(assertDockerForRouting(docker)).rejects.toThrow("Routing needs Docker 28 or newer on this host");
    docker.dockerVersion = "28.0.0";
    await expect(assertDockerForRouting(docker)).resolves.toBeUndefined();
  });

  it("says current: false for an older image or other settings", async () => {
    const docker = new FakeRoutingDocker();
    docker.images.add(ROUTER_IMAGE);
    await ensureRouter(docker, setup);
    expect((await readRouter(docker, setup)).current).toBe(true);
    expect((await readRouter(docker, { ...setup, hostId: "host-2" })).current).toBe(false);
    expect((await readRouter(docker, { ...setup, dataDir: "/other" })).current).toBe(false);
    docker.containers.get("aethera-router")!.image = "itzg/mc-router:1.0.0@sha256:" + "1".repeat(64);
    expect((await readRouter(docker, setup)).current).toBe(false);
  });
});

function env(o: Record<string, string>): NodeJS.ProcessEnv {
  return o as NodeJS.ProcessEnv;
}

function expectedHostConfig() {
  return {
    Binds: ["/srv/aethera/.aethera-router/routes:/routes:ro"],
    PortBindings: { "25565/tcp": [{ HostIp: "", HostPort: "25565" }] },
    ReadonlyRootfs: true,
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges:true"],
    PidsLimit: 256,
    Memory: 67108864,
    MemorySwap: 67108864,
    RestartPolicy: { Name: "unless-stopped" },
    LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
    NetworkMode: "aethera-router-net",
    // No search domain of the host: a stopped server's name never becomes a LAN or cloud name.
    DnsSearch: ["."],
  };
}
