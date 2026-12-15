import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { constants } from "node:fs";
import { execFileSync } from "node:child_process";
import { chmod, chown, link, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createLocalRouting, type LocalRouting } from "@/host/routing";
import { defaultLocalHostDeps } from "@/host/local/deps";
import type { RoutingWish } from "@/host/types";
import { FakeRoutingDocker } from "./fixtures/fake-routing-docker";

// Something else put in place after the look: lstat answers for the key as for the plain file its value names.
const lookAlike = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (target: string, ...rest: unknown[]) =>
    lookAlike.has(String(target))
      ? real.lstat(lookAlike.get(String(target))!)
      : (real.lstat as (...a: unknown[]) => unknown)(target, ...rest)) as typeof real.lstat;
  return { ...real, lstat, default: { ...real, lstat } };
});

// Each removal through the host's handle-based removeInside, as it was asked for.
const removed = vi.hoisted(() => [] as unknown[][]);
vi.mock("@/host/local/contained-file", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/host/local/contained-file")>();
  const removeInside: typeof real.removeInside = async (...args) => {
    removed.push(args);
    return real.removeInside(...args);
  };
  return { ...real, removeInside };
});

// The local host's routing: the router, the project networks, the routes file
// and the kept wish, under one routing lock per process.

const DOMAIN = "play.test";
const PORT_TAKEN = "Bind for 0.0.0.0:25565 failed: port is already allocated";
const SUBNET_KEYS = ["AETHERA_DATA_DIR", "AETHERA_ROUTING_SUBNET", "AETHERA_ROUTER_IMAGE"] as const;

const net = (project: string) => `aethera-route-${project}`;
const srv = (project: string, identifier: string) => ({ id: `${project}-${identifier}`, projectKey: project, identifier });
const serverLabels = (project: string, identifier: string) => ({
  "aethera.type": "minecraft",
  "aethera.project": project,
  "aethera.identifier": identifier,
});

function wish(...routes: [name: string, project: string, identifier: string][]): RoutingWish {
  return { domain: DOMAIN, routes: routes.map(([name, project, identifier]) => ({ name, server: srv(project, identifier) })) };
}

function projectNetwork(docker: FakeRoutingDocker, project: string, index: number): void {
  docker.addNetwork({
    name: net(project),
    labels: { "aethera.type": "route-net", "aethera.project": project },
    subnets: [`10.213.${index}.0/24`],
  });
}

function serverOn(docker: FakeRoutingDocker, project: string, identifier: string, index: number): void {
  docker.addContainer({
    name: `aethera-mc-${project}-${identifier}`,
    labels: serverLabels(project, identifier),
    networks: { [net(project)]: { ip: `10.213.${index}.130` } },
  });
}

const count = (docker: FakeRoutingDocker, call: string) => docker.calls.filter((c) => c === call).length;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Docker as it behaves: each call takes a moment, a name is never taken twice, a network in use stays. */
class StrictDocker extends FakeRoutingDocker {
  private tick() {
    return new Promise<void>((resolve) => setImmediate(resolve));
  }
  override async inspectContainer(name: string) {
    await this.tick();
    return super.inspectContainer(name);
  }
  override async listNetworks() {
    await this.tick();
    return super.listNetworks();
  }
  override async createNetwork(o: Parameters<FakeRoutingDocker["createNetwork"]>[0]) {
    await this.tick();
    if (this.networks.has(o.name)) throw new Error(`network with name ${o.name} already exists`);
    await super.createNetwork(o);
  }
  override async removeNetwork(name: string) {
    await this.tick();
    if ((await super.containersOn(name)).length > 0) throw new Error(`network ${name} has active endpoints`);
    await super.removeNetwork(name);
  }
  override async connect(network: string, container: string, o?: { ip?: string }) {
    await this.tick();
    const c = this.find(container);
    if (!this.networks.has(network)) throw new Error(`network ${network} not found`);
    if (!c) throw new Error(`No such container: ${container}`);
    if (network in c.networks) throw new Error(`endpoint with name ${container} already exists in network ${network}`);
    await super.connect(network, container, o);
  }
  override async createContainer(name: string, body: Record<string, unknown>) {
    await this.tick();
    return super.createContainer(name, body);
  }
  override async start(name: string) {
    await this.tick();
    await super.start(name);
  }
  override async remove(name: string) {
    await this.tick();
    await super.remove(name);
  }
}

let dir: string;
const envBefore: Partial<Record<(typeof SUBNET_KEYS)[number], string | undefined>> = {};
const made: LocalRouting[] = [];

function routingOn(docker: FakeRoutingDocker): LocalRouting {
  const routing = createLocalRouting(defaultLocalHostDeps, { hostId: "host-1", docker });
  made.push(routing);
  return routing;
}

/** What a reboot does to this process: the routing memory is gone, the disk and Docker stay. */
function reboot(): void {
  (globalThis as { __aetheraRoutingMemory?: Map<string, unknown> }).__aetheraRoutingMemory?.clear();
}

const routerFolder = () => path.join(dir, ".aethera-router");
const routesFile = () => path.join(routerFolder(), "routes", "routes.json");
const wishFile = () => path.join(routerFolder(), "wish.json");
const mappings = async () => (JSON.parse(await readFile(routesFile(), "utf-8")) as { mappings: Record<string, unknown> }).mappings;
const exists = (p: string) => lstat(p).then(() => true, () => false);

beforeEach(async () => {
  for (const key of SUBNET_KEYS) envBefore[key] = process.env[key];
  dir = await mkdtemp(path.join(os.tmpdir(), "routing-local-"));
  process.env.AETHERA_DATA_DIR = dir;
  delete process.env.AETHERA_ROUTING_SUBNET;
  delete process.env.AETHERA_ROUTER_IMAGE;
  reboot();
});

afterEach(async () => {
  const routings = made.splice(0);
  for (const routing of routings) routing.stop();
  // A refresh an event started may still be running (a test ends once it has begun): it holds the
  // routing lock of the process and writes in dir. Let it end before dir goes and the next test starts.
  await Promise.allSettled(routings.map((routing) => routing.refresh()));
  for (const key of SUBNET_KEYS) {
    if (envBefore[key] === undefined) delete process.env[key];
    else process.env[key] = envBefore[key];
  }
  reboot();
  await rm(dir, { recursive: true, force: true });
});

describe("local routing", () => {
  it("writes the file, makes the router once, and reloads only on a change", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    const routing = routingOn(docker);

    const state = await routing.apply(wish(["alpha", "p1", "alpha"]));
    expect(state).toMatchObject({ router: "running", current: true, detail: null, networks: 1 });
    expect(state.routes).toEqual([{ name: "alpha", live: true }]);
    expect(await mappings()).toEqual({ "alpha.play.test": { backend: "aethera-mc-p1-alpha:25565", "proxy-protocol": false } });
    expect(JSON.parse(await readFile(wishFile(), "utf-8"))).toEqual(wish(["alpha", "p1", "alpha"]));
    expect(docker.containers.get("aethera-router")!.networks[net("p1")]).toEqual({ ip: "10.213.0.2" });
    expect(count(docker, "createContainer aethera-router")).toBe(1);
    // A router made in this apply read the file when it started.
    expect(docker.calls.filter((c) => c.startsWith("kill"))).toEqual([]);

    const written = await stat(routesFile());
    await routing.apply(wish(["alpha", "p1", "alpha"]));
    const again = await stat(routesFile());
    expect([again.ino, again.mtimeMs]).toEqual([written.ino, written.mtimeMs]);
    expect(docker.calls.filter((c) => c.startsWith("kill"))).toEqual([]);

    const renamed = await routing.apply(wish(["alpha2", "p1", "alpha"]));
    expect(renamed.routes).toEqual([{ name: "alpha2", live: true }]);
    expect(Object.keys(await mappings())).toEqual(["alpha2.play.test"]);
    expect(docker.calls.filter((c) => c.startsWith("kill"))).toEqual(["kill aethera-router HUP"]);
    expect(count(docker, "createContainer aethera-router")).toBe(1);
    expect(docker.calls.filter((c) => c === "remove aethera-router")).toEqual([]);
  });

  it("turns everything off with domain null", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    projectNetwork(docker, "p2", 1);
    serverOn(docker, "p2", "beta", 1);
    const routing = routingOn(docker);
    await routing.apply(wish(["alpha", "p1", "alpha"], ["beta", "p2", "beta"]));
    docker.containers.delete("aethera-mc-p1-alpha");

    const off = await routing.apply({ domain: null, routes: [] });
    expect(off).toEqual({ router: "off", current: true, startedAt: null, detail: null, routes: [], networks: 1 });
    expect(docker.containers.has("aethera-router")).toBe(false);
    expect([...docker.networks.keys()]).toEqual([net("p2")]);
    expect(docker.containers.get("aethera-mc-p2-beta")!.networks).toEqual({ [net("p2")]: { ip: "10.213.1.130" } });
    expect(await exists(path.join(routerFolder(), "routes"))).toBe(false);
    expect(JSON.parse(await readFile(wishFile(), "utf-8"))).toEqual({ domain: null, routes: [] });
    expect(await routing.domain()).toBeNull();
    expect((await routing.status()).router).toBe("off");
  });

  it("removes routes/ through handles when routing is turned off: nothing behind a link in it goes (#92 round 2)", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    const routing = routingOn(docker);
    await routing.apply(wish(["alpha", "p1", "alpha"]));
    const outside = await mkdtemp(path.join(os.tmpdir(), "routing-outside-"));
    try {
      await mkdir(path.join(outside, "inner"));
      await writeFile(path.join(outside, "inner", "keep.txt"), "keep");
      await symlink(outside, path.join(routerFolder(), "routes", "link"), "junction");
      removed.length = 0;
      await routing.apply({ domain: null, routes: [] });
      expect(await exists(path.join(routerFolder(), "routes"))).toBe(false);
      expect(await readFile(path.join(outside, "inner", "keep.txt"), "utf-8")).toBe("keep");
      // Through removeInside, whose every step goes through an open folder: no name on the way can be swapped for a link.
      expect(removed.map(([root, segments]) => [path.resolve(String(root)), segments])).toEqual([[path.resolve(routerFolder()), ["routes"]]]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("takes no kept wish of more routes than a wish can hold (#92 round 2)", async () => {
    const docker = new FakeRoutingDocker();
    await mkdir(routerFolder(), { recursive: true });
    const many = Array.from({ length: 1001 }, (_, i) => ["r" + i, "p1", "alpha"] as [string, string, string]);
    await writeFile(wishFile(), JSON.stringify(wish(...many)), { mode: 0o600 });
    const routing = routingOn(docker);
    expect(await routing.domain()).toBeNull();
    await routing.start();
    expect(docker.calls).toEqual([]);
    // One of ROUTES_MAX is still a wish.
    reboot();
    await writeFile(wishFile(), JSON.stringify(wish(...many.slice(0, 1000))), { mode: 0o600 });
    expect(await routingOn(docker).domain()).toBe(DOMAIN);
  });

  it.skipIf(process.platform === "win32")(
    "takes no kept wish with a second name (a hard link): another user could rewrite it (#92 round 2)",
    async () => {
      const docker = new FakeRoutingDocker();
      projectNetwork(docker, "p1", 0);
      serverOn(docker, "p1", "alpha", 0);
      await routingOn(docker).apply(wish(["alpha", "p1", "alpha"]));
      const outside = await mkdtemp(path.join(os.tmpdir(), "routing-outside-"));
      try {
        await link(wishFile(), path.join(outside, "wish.json"));
        reboot();
        expect(await routingOn(docker).domain()).toBeNull();
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  describe.skipIf(process.platform === "win32" || process.getuid?.() !== 0)("as root, with another user's files (#92 round 2)", () => {
    it("takes no kept wish another user owns", async () => {
      const docker = new FakeRoutingDocker();
      projectNetwork(docker, "p1", 0);
      serverOn(docker, "p1", "alpha", 0);
      await routingOn(docker).apply(wish(["alpha", "p1", "alpha"]));
      await chown(wishFile(), 1000, 1000);
      reboot();
      expect(await routingOn(docker).domain()).toBeNull();
    });

    it("makes .aethera-router the host's own before the wish is written in it, even when the apply fails after", async () => {
      const docker = new FakeRoutingDocker();
      docker.listNetworks = async () => {
        throw new Error("daemon away");
      };
      await mkdir(routerFolder(), { recursive: true });
      await chown(routerFolder(), 1000, 1000);
      await chmod(routerFolder(), 0o777);
      await expect(routingOn(docker).apply(wish(["alpha", "p1", "alpha"]))).rejects.toThrow("daemon away");
      // The wish was written (and kept), into a folder only the host could write in by then.
      expect(JSON.parse(await readFile(wishFile(), "utf-8"))).toEqual(wish(["alpha", "p1", "alpha"]));
      const folder = await stat(routerFolder());
      expect(folder.uid).toBe(0);
      expect(folder.mode & 0o777).toBe(0o755);
    });

    it("makes .aethera-router the host's own before routes/ is removed at a start with routing off", async () => {
      const docker = new FakeRoutingDocker();
      const routing = routingOn(docker);
      await routing.apply({ domain: null, routes: [] });
      await mkdir(path.join(routerFolder(), "routes"), { recursive: true });
      await chown(routerFolder(), 1000, 1000);
      reboot();
      await routingOn(docker).start();
      expect((await stat(routerFolder())).uid).toBe(0);
      expect(await exists(path.join(routerFolder(), "routes"))).toBe(false);
    });
  });

  it("recreates the router only on restartRouter, back on its networks at .2", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    const routing = routingOn(docker);
    await routing.apply(wish(["alpha", "p1", "alpha"]));
    await routing.refresh();
    await routing.apply(wish(["alpha", "p1", "alpha"]));
    expect(count(docker, "createContainer aethera-router")).toBe(1);
    expect(count(docker, "remove aethera-router")).toBe(0);

    docker.calls.length = 0;
    const state = await routing.restartRouter();
    expect(state).toMatchObject({ router: "running", current: true, networks: 1, routes: [{ name: "alpha", live: true }] });
    expect(docker.calls.indexOf("remove aethera-router")).toBeGreaterThanOrEqual(0);
    expect(docker.calls.indexOf("remove aethera-router")).toBeLessThan(docker.calls.indexOf("createContainer aethera-router"));
    expect(docker.containers.get("aethera-router")!.networks[net("p1")]).toEqual({ ip: "10.213.0.2" });
    expect(count(docker, "createContainer aethera-router")).toBe(1);
  });

  it("refuses restartRouter while routing is off", async () => {
    const docker = new FakeRoutingDocker();
    const routing = routingOn(docker);
    await expect(routing.restartRouter()).rejects.toMatchObject({ code: "REFUSED", message: "Routing is off on this host" });
    await routing.apply({ domain: null, routes: [] });
    await expect(routing.restartRouter()).rejects.toMatchObject({ code: "REFUSED", message: "Routing is off on this host" });
    expect(docker.calls.filter((c) => /^(createContainer|start|remove )/.test(c))).toEqual([]);
  });

  it("starts from the kept wish after a reboot and does nothing without one", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);

    const fresh = routingOn(docker);
    await fresh.start();
    expect(docker.calls).toEqual([]);
    expect(await exists(routerFolder())).toBe(false);
    expect(await fresh.domain()).toBeNull();
    expect((await fresh.status()).router).toBe("off");
    fresh.stop();

    await routingOn(docker).apply(wish(["alpha", "p1", "alpha"]));
    expect(count(docker, "createContainer aethera-router")).toBe(1);

    // The router is there after the reboot: never made again.
    reboot();
    docker.calls.length = 0;
    const afterReboot = routingOn(docker);
    await afterReboot.start();
    expect(await afterReboot.domain()).toBe(DOMAIN);
    expect(docker.calls.filter((c) => /^(createContainer|remove )/.test(c))).toEqual([]);
    expect((await afterReboot.status()).routes).toEqual([{ name: "alpha", live: true }]);
    afterReboot.stop();

    // The router is gone after the reboot: made again, on its network at .2.
    reboot();
    docker.containers.delete("aethera-router");
    docker.calls.length = 0;
    const missing = routingOn(docker);
    await missing.start();
    expect(count(docker, "createContainer aethera-router")).toBe(1);
    expect(docker.containers.get("aethera-router")!.networks[net("p1")]).toEqual({ ip: "10.213.0.2" });
    expect(Object.keys(await mappings())).toEqual(["alpha.play.test"]);
  });

  it("follows a server container's create event with a refresh", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    let refreshes = 0;
    const version = docker.version.bind(docker);
    docker.version = async () => {
      refreshes++;
      return version();
    };
    const routing = routingOn(docker);
    expect((await routing.apply(wish(["alpha", "p1", "alpha"], ["bravo", "p1", "bravo"]))).routes).toEqual([
      { name: "alpha", live: true },
      { name: "bravo", live: false, reason: "no-container" },
    ]);
    await routing.start();
    const before = refreshes;

    docker.emit({ action: "create", labels: { "aethera.type": "router" } });
    serverOn(docker, "p1", "bravo", 0);
    docker.emit({ action: "create", labels: serverLabels("p1", "bravo") });
    // The file is written before the refresh has told its state: wait for the state, not the file.
    await vi.waitFor(async () => {
      expect(await mappings()).toHaveProperty(["bravo.play.test"]);
      expect((await routing.status()).routes).toEqual([
        { name: "alpha", live: true },
        { name: "bravo", live: true },
      ]);
    });
    expect(refreshes).toBe(before + 1);

    // At most once a second: two more events within it make one refresh, later.
    docker.emit({ action: "destroy", labels: serverLabels("p1", "bravo") });
    docker.emit({ action: "create", labels: serverLabels("p1", "bravo") });
    await sleep(200);
    expect(refreshes).toBe(before + 1);
    await vi.waitFor(() => expect(refreshes).toBe(before + 2), { timeout: 2500 });

    routing.stop();
    docker.emit({ action: "create", labels: serverLabels("p1", "bravo") });
    await sleep(50);
    expect(refreshes).toBe(before + 2);
  });

  it("refreshes once Docker's event stream is open again: a server made while it was closed is routed (#92)", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    const routing = routingOn(docker);
    await routing.apply(wish(["alpha", "p1", "alpha"], ["bravo", "p1", "bravo"]));
    await routing.start();
    expect(Object.keys(await mappings())).toEqual(["alpha.play.test"]);

    // Docker restarted: bravo was made meanwhile, alpha went, and no event told of either.
    serverOn(docker, "p1", "bravo", 0);
    docker.containers.delete("aethera-mc-p1-alpha");
    docker.reopen();
    // The file is written before the refresh has told its state: wait for the state, not the file.
    await vi.waitFor(
      async () => {
        expect(Object.keys(await mappings())).toEqual(["bravo.play.test"]);
        expect((await routing.status()).routes).toEqual([
          { name: "alpha", live: false, reason: "no-container" },
          { name: "bravo", live: true },
        ]);
      },
      { timeout: 3000 },
    );
  });

  it("opens no event stream without a domain, opens one when a domain is set and closes it when it goes (#92)", async () => {
    const docker = new FakeRoutingDocker();
    const fresh = routingOn(docker);
    await fresh.start();
    expect(docker.following).toBe(0);
    await fresh.apply({ domain: null, routes: [] });
    expect(docker.following).toBe(0);
    reboot();
    await routingOn(docker).start();
    expect(docker.following).toBe(0);

    const routing = routingOn(docker);
    await routing.apply(wish());
    expect(docker.following).toBe(1);
    await routing.apply(wish());
    await routing.start();
    expect(docker.following).toBe(1);
    await routing.apply({ domain: null, routes: [] });
    expect(docker.following).toBe(0);

    // After a reboot, the kept wish's domain opens it again.
    await routing.apply(wish());
    routing.stop();
    reboot();
    await routingOn(docker).start();
    expect(docker.following).toBe(1);
  });

  it("asks nothing of Docker at a start without a kept wish, so a Docker that is down is no error then (#92)", async () => {
    const down = new Error("connect ENOENT /var/run/docker.sock");
    const routing = createLocalRouting(
      {
        ...defaultLocalHostDeps,
        docker: {
          getDockerClient: async () => {
            throw down;
          },
          getOrchestrator: async () => {
            throw down;
          },
        },
      },
      { hostId: "host-1" },
    );
    made.push(routing);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await routing.start();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("refuses a wish that names a route twice and keeps the wish and file it had (#92)", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    serverOn(docker, "p1", "beta", 0);
    const routing = routingOn(docker);
    await routing.apply(wish(["alpha", "p1", "alpha"]));
    const [wishBefore, fileBefore] = await Promise.all([readFile(wishFile(), "utf-8"), readFile(routesFile(), "utf-8")]);
    docker.calls.length = 0;

    await expect(routing.apply(wish(["alpha", "p1", "alpha"], ["alpha", "p1", "beta"]))).rejects.toMatchObject({
      code: "REFUSED",
      message: "A route name twice",
    });
    expect(await readFile(wishFile(), "utf-8")).toBe(wishBefore);
    expect(await readFile(routesFile(), "utf-8")).toBe(fileBefore);
    expect(docker.calls).toEqual([]);
    expect((await routing.status()).routes).toEqual([{ name: "alpha", live: true }]);
  });

  describe("the route to CloudNet's proxy on this machine (#64)", () => {
    const cloudnet = { name: "lobby", port: 44950, proxyProtocol: true };

    it("is written as the only route too, to the bridge's own address, and kept in the wish", async () => {
      const docker = new FakeRoutingDocker();
      const state = await routingOn(docker).apply({ ...wish(), cloudnet });
      expect(state).toMatchObject({ router: "running", current: true, routes: [{ name: "lobby", live: true }] });
      expect(await mappings()).toEqual({ "lobby.play.test": { backend: "172.17.0.1:44950", "proxy-protocol": true } });
      expect(JSON.parse(await readFile(wishFile(), "utf-8"))).toEqual({ ...wish(), cloudnet });

      // A start from the kept wish keeps it, and a wish without it takes it away.
      reboot();
      const started = routingOn(docker);
      await started.start();
      expect((await started.status()).routes).toEqual([{ name: "lobby", live: true }]);
      await started.apply(wish());
      expect(await mappings()).toEqual({});
    });

    it("asks for the bridge's address only when there is such a route", async () => {
      const docker = new FakeRoutingDocker();
      await routingOn(docker).apply(wish());
      expect(count(docker, "bridgeGateway")).toBe(0);
    });

    it("is left out, with why, where Docker has no bridge; the servers' routes stay", async () => {
      const docker = new FakeRoutingDocker();
      docker.bridge = null;
      projectNetwork(docker, "p1", 0);
      serverOn(docker, "p1", "alpha", 0);
      const state = await routingOn(docker).apply({ ...wish(["alpha", "p1", "alpha"]), cloudnet });
      expect(state.routes).toEqual([
        { name: "alpha", live: true },
        { name: "lobby", live: false, reason: "no-bridge" },
      ]);
      expect(Object.keys(await mappings())).toEqual(["alpha.play.test"]);
    });

    it.each([
      ["a server's name", { ...cloudnet, name: "alpha" }],
      ["a name that is none", { ...cloudnet, name: "lobby.evil" }],
      ["a port of the system", { ...cloudnet, port: 22 }],
      ["a port that is text", { ...cloudnet, port: "44950" }],
      ["an address of its own", { ...cloudnet, backend: "10.0.0.5:44950" }],
      ["no word about PROXY", { name: "lobby", port: 44950 }],
      ["null", null],
    ])("is refused with %s, and the wish and file stay", async (_what, bad) => {
      const docker = new FakeRoutingDocker();
      projectNetwork(docker, "p1", 0);
      serverOn(docker, "p1", "alpha", 0);
      const routing = routingOn(docker);
      await routing.apply(wish(["alpha", "p1", "alpha"]));
      await expect(routing.apply({ ...wish(["alpha", "p1", "alpha"]), cloudnet: bad as never })).rejects.toMatchObject({ code: "REFUSED" });
      expect(JSON.parse(await readFile(wishFile(), "utf-8"))).toEqual(wish(["alpha", "p1", "alpha"]));
      expect(Object.keys(await mappings())).toEqual(["alpha.play.test"]);
    });

    it("a kept wish with a bad one is no wish", async () => {
      const docker = new FakeRoutingDocker();
      await routingOn(docker).apply({ ...wish(), cloudnet });
      await writeFile(wishFile(), JSON.stringify({ ...wish(), cloudnet: { ...cloudnet, port: 22 } }));
      reboot();
      docker.calls.length = 0;
      const started = routingOn(docker);
      await started.start();
      expect(await started.domain()).toBeNull();
      expect(docker.calls).toEqual([]);
    });
  });

  it("tells a running router to read the file again after a failure left it unread, in this process or the next (#92)", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    const routing = routingOn(docker);
    await routing.apply(wish(["alpha", "p1", "alpha"]));
    const hups = () => docker.calls.filter((c) => c === "kill aethera-router HUP").length;

    // The rename's file is written, then the reload fails: the router still has the old name.
    const kill = docker.kill.bind(docker);
    docker.kill = async () => {
      throw new Error("Docker does not answer");
    };
    await expect(routing.apply(wish(["alpha2", "p1", "alpha"]))).rejects.toThrow("Docker does not answer");
    expect(Object.keys(await mappings())).toEqual(["alpha2.play.test"]);
    docker.kill = kill;
    // The same wish again: the file is the same, the router is told all the same.
    await routing.apply(wish(["alpha2", "p1", "alpha"]));
    expect(hups()).toBe(1);
    await routing.apply(wish(["alpha2", "p1", "alpha"]));
    expect(hups()).toBe(1);

    // A process that ended between the write and the reload: the next one tells the router.
    docker.kill = async () => {
      throw new Error("Docker does not answer");
    };
    await expect(routing.apply(wish(["alpha3", "p1", "alpha"]))).rejects.toThrow("Docker does not answer");
    docker.kill = kill;
    reboot();
    await routingOn(docker).start();
    expect(hups()).toBe(2);
  });

  it("replaces a router another enrolment of this machine left with this host's, which reads the file at its start (#92)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    docker.addContainer({
      name: "aethera-router",
      labels: { "aethera.type": "router", "aethera.host": "65f0000000000000000000a1" },
      env: ["ROUTES_CONFIG=/routes/routes.json"],
      networks: { [net("p1")]: { ip: "10.213.0.2" } },
    });

    const state = await routingOn(docker).apply(wish(["alpha", "p1", "alpha"]));
    expect(state).toMatchObject({ router: "running", current: true, routes: [{ name: "alpha", live: true }] });
    const now = docker.containers.get("aethera-router")!;
    expect(now.labels["aethera.host"]).toBe("host-1");
    expect(now.networks[net("p1")]).toEqual({ ip: "10.213.0.2" });
    // Never a HUP right after its start: it read the file then.
    expect(docker.calls.filter((c) => /^(remove|createContainer|start|kill) /.test(c))).toEqual([
      "remove aethera-router",
      "createContainer aethera-router",
      "start aethera-router",
    ]);
    // Said once, with both hosts (#92 review).
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/"65f0000000000000000000a1".*"host-1"/);
    warn.mockRestore();
  });

  it.skipIf(process.platform === "win32")(
    "reads the kept wish on a handle that waits on no pipe: one put at wish.json after the look is no wish (#92 review)",
    async () => {
      const docker = new FakeRoutingDocker();
      await mkdir(routerFolder(), { recursive: true });
      execFileSync("mkfifo", [wishFile()]);
      const plain = path.join(dir, "plain.json");
      await writeFile(plain, "{}");
      lookAlike.set(wishFile(), plain);
      try {
        const outcome = await Promise.race([
          routingOn(docker).start().then(() => "started"),
          sleep(2000).then(() => "hung"),
        ]);
        // A reader that waits on the pipe (the read before) is let go, so the test ends either way.
        const writer = await open(wishFile(), constants.O_WRONLY | constants.O_NONBLOCK).catch(() => null);
        await writer?.close();
        expect(outcome).toBe("started");
        expect(docker.calls).toEqual([]);
      } finally {
        lookAlike.clear();
      }
    },
  );

  it("rewrites a routes.json that does not parse", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    await routingOn(docker).apply(wish(["alpha", "p1", "alpha"]));
    await writeFile(routesFile(), '{"mappings": {"alpha.play.te');

    reboot();
    docker.calls.length = 0;
    await routingOn(docker).start();
    expect(await mappings()).toEqual({ "alpha.play.test": { backend: "aethera-mc-p1-alpha:25565", "proxy-protocol": false } });
    expect(docker.calls).toContain("kill aethera-router HUP");
  });

  it("keeps one router, one network per project and the last wish when apply, restart and a deploy come at once (Review Focus 4)", async () => {
    const docker = new StrictDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    const routing = routingOn(docker);
    await routing.apply({ domain: DOMAIN, routes: [] });
    const last = wish(["alpha", "p1", "alpha"], ["beta", "p2", "beta"]);

    const deploy = async (network: string) => {
      if (!docker.networks.has(network)) throw new Error(`network ${network} not found`);
      await new Promise<void>((resolve) => setImmediate(resolve));
      docker.addContainer({
        name: "aethera-mc-p2-beta",
        labels: serverLabels("p2", "beta"),
        networks: { [network]: { ip: "10.213.1.130" } },
      });
      return network;
    };
    const [, restarted, deployed, applied] = await Promise.all([
      routing.apply(wish(["alpha", "p1", "alpha"])),
      routing.restartRouter(),
      routing.deployRouted(srv("p2", "beta"), { proxy: "none" }, deploy).then(async (network) => {
        await routing.refresh();
        return network;
      }),
      routing.apply(last),
      routing.restartRouter(),
    ]);

    expect(restarted.router).toBe("running");
    expect(deployed).toBe(net("p2"));
    expect(applied.router).toBe("running");
    const routers = [...docker.containers.values()].filter((c) => c.labels["aethera.type"] === "router");
    expect(routers).toHaveLength(1);
    // Made by the first apply, then once per restart.
    expect(count(docker, "createContainer aethera-router")).toBe(3);
    expect(count(docker, "remove aethera-router")).toBe(2);
    expect(count(docker, "createNetwork aethera-route-p2")).toBe(1);
    expect(count(docker, "createNetwork aethera-router-net")).toBe(1);
    expect([...docker.networks.keys()].sort()).toEqual(["aethera-route-p1", "aethera-route-p2", "aethera-router-net"]);
    expect(routers[0].networks).toMatchObject({ [net("p1")]: { ip: "10.213.0.2" }, [net("p2")]: { ip: "10.213.1.2" } });
    expect(JSON.parse(await readFile(wishFile(), "utf-8"))).toEqual(last);
    expect(Object.keys(await mappings()).sort()).toEqual(["alpha.play.test", "beta.play.test"]);
    expect((await routing.status()).routes).toEqual([
      { name: "alpha", live: true },
      { name: "beta", live: true },
    ]);
  });

  it("starts no router on a link at .aethera-router/routes and says why (Review Focus 3)", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    const routing = routingOn(docker);
    const outside = await mkdtemp(path.join(os.tmpdir(), "routing-outside-"));
    const noRouter = () => expect(docker.calls.filter((c) => /^(createContainer|start|kill)/.test(c))).toEqual([]);
    try {
      await mkdir(path.join(outside, "routes"));
      await writeFile(path.join(outside, "keep"), "keep\n");

      // routes/ is a link.
      await mkdir(routerFolder());
      await symlink(outside, path.join(routerFolder(), "routes"), "junction");
      const linked = await routing.apply(wish(["alpha", "p1", "alpha"]));
      expect(linked.router).toBe("missing");
      expect(linked.detail).toMatch(/routes is not a plain folder: .*no router/);
      expect((await routing.status()).detail).toBe(linked.detail);
      expect((await routing.restartRouter()).detail).toBe(linked.detail);
      await routing.refresh();
      noRouter();
      expect((await readdir(outside)).sort()).toEqual(["keep", "routes"]);
      expect(await exists(wishFile())).toBe(false);

      // .aethera-router itself is a link: nothing is written there, nothing removed.
      await rm(path.join(routerFolder(), "routes"), { recursive: true, force: true });
      await rm(routerFolder(), { recursive: true, force: true });
      expect(await readFile(path.join(outside, "keep"), "utf-8")).toBe("keep\n");
      await symlink(outside, routerFolder(), "junction");
      const rootLinked = await routing.apply(wish(["alpha", "p1", "alpha"]));
      expect(rootLinked.detail).toMatch(/\.aethera-router is not a plain folder/);
      const off = await routing.apply({ domain: null, routes: [] });
      expect(off.router).toBe("off");
      expect(off.detail).toMatch(/\.aethera-router is not a plain folder/);
      noRouter();
      expect((await readdir(outside)).sort()).toEqual(["keep", "routes"]);
      await rm(routerFolder(), { recursive: true, force: true });

      // A file where .aethera-router belongs.
      await writeFile(routerFolder(), "not a folder\n");
      expect((await routing.apply(wish(["alpha", "p1", "alpha"]))).detail).toMatch(/\.aethera-router is not a plain folder/);
      expect(await readFile(routerFolder(), "utf-8")).toBe("not a folder\n");
      noRouter();
      await rm(routerFolder());

      // A folder where routes.json belongs.
      await mkdir(routesFile(), { recursive: true });
      const notAFile = await routing.apply(wish(["alpha", "p1", "alpha"]));
      expect(notAFile.detail).toMatch(/routes\.json is not a plain file/);
      noRouter();

      // routes.json is a link (a file link needs a privilege on Windows).
      await rm(routesFile(), { recursive: true, force: true });
      await writeFile(path.join(outside, "target.json"), "keep\n");
      const fileLink = await symlink(path.join(outside, "target.json"), routesFile(), "file").then(
        () => true,
        () => false,
      );
      if (fileLink) {
        const state = await routing.apply(wish(["alpha", "p1", "alpha"]));
        expect(state.detail).toMatch(/routes\.json is not a plain file/);
        expect(await readFile(path.join(outside, "target.json"), "utf-8")).toBe("keep\n");
        noRouter();
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("says waiting-port while 25565 is taken, in status too, and starts the router once it is free", async () => {
    const docker = new FakeRoutingDocker();
    const start = docker.start.bind(docker);
    docker.start = async () => {
      throw new Error(PORT_TAKEN);
    };
    const routing = routingOn(docker);
    expect((await routing.apply(wish())).router).toBe("waiting-port");
    expect((await routing.status()).router).toBe("waiting-port");
    expect((await routing.restartRouter()).router).toBe("waiting-port");
    expect((await routing.status()).router).toBe("waiting-port");

    docker.start = start;
    expect((await routing.apply(wish())).router).toBe("running");
    expect((await routing.status()).router).toBe("running");
  });

  it("keeps the old file when the built one fails its check, and says why", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    const routing = routingOn(docker);
    await routing.apply(wish(["alpha", "p1", "alpha"]));
    const before = await readFile(routesFile(), "utf-8");

    const state = await routing.apply(wish(["Not_A_Name", "p1", "alpha"]));
    expect(state.detail).toBe("Not_A_Name.play.test is not a host of play.test");
    expect(state.routes).toEqual([{ name: "alpha", live: true }]);
    expect(await readFile(routesFile(), "utf-8")).toBe(before);
    expect((await routing.status()).detail).toBe(state.detail);

    expect((await routing.apply(wish(["alpha", "p1", "alpha"]))).detail).toBeNull();
  });

  it("gives a router whose first file fails its check an empty one to read, and says why", async () => {
    const docker = new FakeRoutingDocker();
    projectNetwork(docker, "p1", 0);
    serverOn(docker, "p1", "alpha", 0);
    const routing = routingOn(docker);

    const state = await routing.apply(wish(["Not_A_Name", "p1", "alpha"]));
    expect(state).toMatchObject({ router: "running", detail: "Not_A_Name.play.test is not a host of play.test", routes: [] });
    expect(await readFile(routesFile(), "utf-8")).toBe('{"mappings":{}}');
    expect(count(docker, "createContainer aethera-router")).toBe(1);
  });

  it("refuses an apply while AETHERA_ROUTING_SUBNET is no range, and keeps the wish it had", async () => {
    const docker = new FakeRoutingDocker();
    const routing = routingOn(docker);
    process.env.AETHERA_ROUTING_SUBNET = "10.0.0.0/8";
    await expect(routing.apply(wish())).rejects.toMatchObject({
      code: "REFUSED",
      message: "AETHERA_ROUTING_SUBNET is not an IPv4 range from /16 to /22: 10.0.0.0/8",
    });
    expect(await exists(routerFolder())).toBe(false);
    expect(await routing.domain()).toBeNull();
    expect(docker.calls).toEqual([]);
  });

  it("writes the proxy setup in a routed deploy and again before a start", async () => {
    const docker = new FakeRoutingDocker();
    const routing = routingOn(docker);
    const folder = path.join(dir, "p1-alpha");
    const paper = path.join(folder, "config", "paper-global.yml");
    const fabric = path.join(folder, "config", "proxy_protocol_support.json");
    await mkdir(path.dirname(paper), { recursive: true });
    await writeFile(paper, "proxies:\n  proxy-protocol: true\n");

    await expect(routing.deployRouted(srv("p1", "alpha"), { proxy: "fabric" }, async () => 1)).rejects.toMatchObject({
      code: "REFUSED",
      message: "Routing is off on this host",
    });
    expect(docker.networks.size).toBe(0);

    await routing.apply(wish());
    const made = await routing.deployRouted(srv("p1", "alpha"), { proxy: "fabric", proxyOff: "paper" }, async (network) => {
      expect(await readFile(paper, "utf-8")).toContain("proxy-protocol: false");
      expect(JSON.parse(await readFile(fabric, "utf-8"))).toMatchObject({ enableProxyProtocol: true, proxyServerIPs: ["10.213.0.2"] });
      expect(docker.containers.get("aethera-router")!.networks[network]).toEqual({ ip: "10.213.0.2" });
      docker.addContainer({ name: "aethera-mc-p1-alpha", labels: serverLabels("p1", "alpha"), networks: { [network]: { ip: "10.213.0.130" } } });
      return network;
    });
    expect(made).toBe(net("p1"));

    await rm(fabric);
    await routing.beforeStart({ ...serverLabels("p1", "alpha"), "aethera.route.proxy": "none" });
    await routing.beforeStart({ "aethera.type": "router", "aethera.route.proxy": "fabric" });
    expect(await exists(fabric)).toBe(false);
    await routing.beforeStart({ ...serverLabels("p1", "alpha"), "aethera.route.proxy": "fabric" });
    expect(JSON.parse(await readFile(fabric, "utf-8"))).toMatchObject({ enableProxyProtocol: true, proxyServerIPs: ["10.213.0.2"] });
  });
});
