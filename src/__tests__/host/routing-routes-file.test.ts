import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { constants } from "node:fs";
import { execFileSync } from "node:child_process";
import { chmod, chown, link, mkdtemp, open, rm, mkdir, writeFile, readFile, symlink, stat } from "node:fs/promises";
import { FakeRoutingDocker } from "./fixtures/fake-routing-docker";
import {
  buildRoutes,
  checkRoutesFile,
  writeRoutesFile,
  routerDir,
  ROUTES_FILE_MAX_BYTES,
} from "@/host/routing/routes-file";
import { writeWhole } from "@/host/local/write-whole";
import type { RouteReason } from "@/host/types";

// A link put in place after the host looked: lstat answers for these paths as
// if it had looked before the swap (what it sees is the link's target).
const swapped = vi.hoisted(() => new Set<string>());
// Something else put in place after the look: lstat answers for the key as for the plain file its value names.
const lookAlike = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (target: string, ...rest: unknown[]) =>
    lookAlike.has(String(target))
      ? real.lstat(lookAlike.get(String(target))!)
      : swapped.has(String(target))
        ? real.stat(target)
        : (real.lstat as (...a: unknown[]) => unknown)(target, ...rest)) as typeof real.lstat;
  return { ...real, lstat, default: { ...real, lstat } };
});

const DOMAIN = "node1.test";
const srv = (project: string, identifier: string) => ({ id: `${project}-${identifier}`, projectKey: project, identifier });
const SERVER_LABELS = (p: string, i: string) => ({ "aethera.type": "minecraft", "aethera.project": p, "aethera.identifier": i });
const ROUTE_NET = (p: string) => ({ name: `aethera-route-${p}`, labels: { "aethera.type": "route-net", "aethera.project": p } });

function goodServer(docker: FakeRoutingDocker, p: string, i: string, extra: { env?: string[]; labels?: Record<string, string> } = {}) {
  docker.addNetwork(ROUTE_NET(p));
  docker.addContainer({
    name: `aethera-mc-${p}-${i}`,
    labels: { ...SERVER_LABELS(p, i), ...extra.labels },
    env: extra.env ?? [],
    networks: { [`aethera-route-${p}`]: { ip: "10.213.0.5" } },
  });
}

describe("routes file: building", () => {
  it("writes a mapping per good route, with the port from SERVER_PORT and the flag from the label", async () => {
    const docker = new FakeRoutingDocker();
    goodServer(docker, "p1", "alpha", { env: ["SERVER_PORT=25570"], labels: { "aethera.route.proxy": "paper" } });
    goodServer(docker, "p2", "bravo");
    const { file, routes } = await buildRoutes(docker, {
      domain: DOMAIN,
      routes: [
        { name: "alpha", server: srv("p1", "alpha") },
        { name: "bravo", server: srv("p2", "bravo") },
      ],
    });
    expect(file.mappings).toEqual({
      "alpha.node1.test": { backend: "aethera-mc-p1-alpha:25570", "proxy-protocol": true },
      "bravo.node1.test": { backend: "aethera-mc-p2-bravo:25565", "proxy-protocol": false },
    });
    expect(routes).toEqual([
      { name: "alpha", live: true },
      { name: "bravo", live: true },
    ]);
  });

  it.each<[RouteReason, string, (d: FakeRoutingDocker) => void]>([
    ["no-container", "no container of that name", () => {}],
    [
      "not-a-server",
      "a container without the server labels",
      (d) => {
        d.addNetwork(ROUTE_NET("p1"));
        d.addContainer({ name: "aethera-mc-p1-s", labels: {}, networks: { "aethera-route-p1": { ip: "1.1.1.1" } } });
      },
    ],
    [
      "other-server",
      "labels of project p2 under the name of p1's server",
      (d) => {
        d.addNetwork(ROUTE_NET("p1"));
        d.addContainer({ name: "aethera-mc-p1-s", labels: SERVER_LABELS("p2", "s"), networks: { "aethera-route-p1": { ip: "1.1.1.1" } } });
      },
    ],
    [
      "not-on-network",
      "not on aethera-route-p1",
      (d) => {
        d.addNetwork(ROUTE_NET("p1"));
        d.addContainer({ name: "aethera-mc-p1-s", labels: SERVER_LABELS("p1", "s") });
      },
    ],
    [
      "not-on-network",
      "that network without Aethera's labels",
      (d) => {
        d.addNetwork({ name: "aethera-route-p1" });
        d.addContainer({ name: "aethera-mc-p1-s", labels: SERVER_LABELS("p1", "s"), networks: { "aethera-route-p1": { ip: "1.1.1.1" } } });
      },
    ],
    ...["abc", "0", "70000", ""].map(
      (port): [RouteReason, string, (d: FakeRoutingDocker) => void] => [
        "no-port",
        `SERVER_PORT=${port}`,
        (d) => goodServer(d, "p1", "s", { env: [`SERVER_PORT=${port}`] }),
      ],
    ),
  ])("leaves out a route with %s (%s), writes the others, and says why", async (reason, _what, setup) => {
    const docker = new FakeRoutingDocker();
    setup(docker);
    goodServer(docker, "p3", "ok");
    const { file, routes } = await buildRoutes(docker, {
      domain: DOMAIN,
      routes: [
        { name: "bad", server: srv("p1", "s") },
        { name: "ok", server: srv("p3", "ok") },
      ],
    });
    expect(Object.keys(file.mappings)).toEqual(["ok.node1.test"]);
    expect(routes).toEqual([{ name: "bad", live: false, reason }, { name: "ok", live: true }]);
  });

  it.each([
    ["a dot", srv("p", "s.evil.example")],
    ["a capital", srv("P", "s")],
    ["an underscore", srv("p", "s_1")],
  ])("leaves out a route whose server has %s in its name, without looking for it, and writes the others", async (_what, bad) => {
    const docker = new FakeRoutingDocker();
    // Even a container that passes every other check under that name.
    goodServer(docker, bad.projectKey, bad.identifier);
    goodServer(docker, "p3", "ok");
    const looked: string[] = [];
    const inspect = docker.inspectContainer.bind(docker);
    docker.inspectContainer = async (name) => {
      looked.push(name);
      return inspect(name);
    };
    const { file, routes } = await buildRoutes(docker, {
      domain: DOMAIN,
      routes: [
        { name: "bad", server: bad },
        { name: "ok", server: srv("p3", "ok") },
      ],
    });
    expect(file.mappings).toEqual({ "ok.node1.test": { backend: "aethera-mc-p3-ok:25565", "proxy-protocol": false } });
    expect(routes).toEqual([{ name: "bad", live: false, reason: "not-a-server" }, { name: "ok", live: true }]);
    expect(looked).toEqual(["aethera-mc-p3-ok"]);
  });

  it("proxy-protocol is false for a label that is not a proxy kind", async () => {
    const docker = new FakeRoutingDocker();
    goodServer(docker, "p1", "a", { labels: { "aethera.route.proxy": "velocity" } });
    const { file } = await buildRoutes(docker, { domain: DOMAIN, routes: [{ name: "a", server: srv("p1", "a") }] });
    expect(file.mappings["a.node1.test"]["proxy-protocol"]).toBe(false);
  });

  it("routes a name the wish holds twice to neither server, never one over the other, and writes the others (#92)", async () => {
    const docker = new FakeRoutingDocker();
    goodServer(docker, "p1", "a");
    goodServer(docker, "p1", "b");
    goodServer(docker, "p2", "c");
    for (const order of [
      ["a", "b"],
      ["b", "a"],
    ]) {
      const { file, routes } = await buildRoutes(docker, {
        domain: DOMAIN,
        routes: [
          { name: "twice", server: srv("p1", order[0]) },
          { name: "ok", server: srv("p2", "c") },
          { name: "twice", server: srv("p1", order[1]) },
        ],
      });
      expect(file.mappings).toEqual({ "ok.node1.test": { backend: "aethera-mc-p2-c:25565", "proxy-protocol": false } });
      expect(routes).toEqual([
        { name: "twice", live: false, reason: "name-twice" },
        { name: "ok", live: true },
        { name: "twice", live: false, reason: "name-twice" },
      ]);
    }
  });

  it("builds a file of 1000 routes at the longest name, domain and backend that passes its check: the size limit freezes no wish (#92)", async () => {
    const docker = new FakeRoutingDocker();
    // A 63-character name under a 189-character domain: a 253-character hostname.
    const domain = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(61)}`;
    expect(domain).toHaveLength(189);
    const project = "p".repeat(64);
    docker.addNetwork(ROUTE_NET(project));
    const routes = Array.from({ length: 1000 }, (_, i) => {
      const identifier = `s${String(i).padStart(4, "0")}`.padEnd(64, "x");
      docker.addContainer({
        name: `aethera-mc-${project}-${identifier}`,
        labels: SERVER_LABELS(project, identifier),
        env: ["SERVER_PORT=65535"],
        networks: { [`aethera-route-${project}`]: { ip: "10.213.0.5" } },
      });
      return { name: `n${String(i).padStart(4, "0")}`.padEnd(63, "a"), server: srv(project, identifier) };
    });
    // And CloudNet's proxy on the panel's machine, beside the 1000 (#64).
    const cloudnet = { name: "c".repeat(63), port: 44950, proxyProtocol: false };
    const bridge = "192.168.100.100";
    const { file, routes: states } = await buildRoutes(docker, { domain, routes, cloudnet }, bridge);
    expect(states).toHaveLength(1001);
    expect(states.every((route) => route.live)).toBe(true);
    const text = JSON.stringify(file);
    // The limit is this file, to the byte: it follows from ROUTES_MAX and the longest routes.
    expect(Buffer.byteLength(text, "utf-8")).toBe(ROUTES_FILE_MAX_BYTES);
    expect(checkRoutesFile(text, domain, bridge)).toBeNull();
    expect(checkRoutesFile(`${text} `, domain, bridge)).toBe("The routes file is too large");
  });

  describe("the route to CloudNet's proxy on this machine (#64)", () => {
    const BRIDGE = "172.17.0.1";
    const cloudnet = (more: object = {}) => ({ name: "lobby", port: 44950, proxyProtocol: false, ...more });

    it.each([true, false])("goes to the machine's address on Docker's bridge, with PROXY as asked (%s), also as the only route", async (on) => {
      const { file, routes } = await buildRoutes(new FakeRoutingDocker(), { domain: DOMAIN, routes: [], cloudnet: cloudnet({ proxyProtocol: on }) }, BRIDGE);
      expect(file.mappings).toEqual({ "lobby.node1.test": { backend: "172.17.0.1:44950", "proxy-protocol": on } });
      expect(routes).toEqual([{ name: "lobby", live: true }]);
      expect(checkRoutesFile(JSON.stringify(file), DOMAIN, BRIDGE)).toBeNull();
    });

    it("is left out where Docker has no bridge, and the servers' routes are written", async () => {
      const docker = new FakeRoutingDocker();
      goodServer(docker, "p1", "a");
      const { file, routes } = await buildRoutes(docker, { domain: DOMAIN, routes: [{ name: "a", server: srv("p1", "a") }], cloudnet: cloudnet() }, null);
      expect(Object.keys(file.mappings)).toEqual(["a.node1.test"]);
      expect(routes).toEqual([
        { name: "a", live: true },
        { name: "lobby", live: false, reason: "no-bridge" },
      ]);
    });

    it("a name a server has too goes to neither: never to whom comes last", async () => {
      const docker = new FakeRoutingDocker();
      goodServer(docker, "p1", "a");
      const { file, routes } = await buildRoutes(docker, { domain: DOMAIN, routes: [{ name: "lobby", server: srv("p1", "a") }], cloudnet: cloudnet() }, BRIDGE);
      expect(file.mappings).toEqual({});
      expect(routes).toEqual([
        { name: "lobby", live: false, reason: "name-twice" },
        { name: "lobby", live: false, reason: "name-twice" },
      ]);
    });
  });
});

describe("routes file: checking", () => {
  const good = { mappings: { "a.node1.test": { backend: "aethera-mc-p-a:25565", "proxy-protocol": false } } };
  it("accepts a good file", () => {
    expect(checkRoutesFile(JSON.stringify(good), DOMAIN)).toBeNull();
    expect(checkRoutesFile(JSON.stringify({ mappings: {} }), DOMAIN)).toBeNull();
  });
  it("refuses a file with a key beside mappings, 1001 routes, a host outside the domain, or more bytes than the limit", () => {
    expect(checkRoutesFile(JSON.stringify({ ...good, "default-server": "x:1" }), DOMAIN)).not.toBeNull();
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 1001; i++) many[`n${i}.node1.test`] = { backend: "c:25565", "proxy-protocol": false };
    expect(checkRoutesFile(JSON.stringify({ mappings: many }), DOMAIN)).toMatch(/1000/);
    const route = (host: string, backend: string) =>
      JSON.stringify({ mappings: { [host]: { backend, "proxy-protocol": false } } });
    expect(checkRoutesFile(route("a.other.test", "c:25565"), DOMAIN)).toMatch(/not a host of/);
    expect(checkRoutesFile(route("node1.test", "c:25565"), DOMAIN)).not.toBeNull();
    expect(checkRoutesFile(route("a.b.node1.test", "c:25565"), DOMAIN)).not.toBeNull();
    expect(checkRoutesFile(route("a.node1.test", "c:0"), DOMAIN)).not.toBeNull();
    expect(checkRoutesFile(JSON.stringify({ mappings: { "a.node1.test": { backend: "c:1", "proxy-protocol": "yes" } } }), DOMAIN)).not.toBeNull();
    expect(checkRoutesFile(JSON.stringify({ mappings: { "a.node1.test": { backend: "c:1", "proxy-protocol": true, x: 1 } } }), DOMAIN)).not.toBeNull();
    expect(checkRoutesFile("{", DOMAIN)).not.toBeNull();
    expect(checkRoutesFile(" ".repeat(ROUTES_FILE_MAX_BYTES + 1), DOMAIN)).toMatch(/too large/);
  });

  const withBackend = (backend: string) =>
    JSON.stringify({ mappings: { "a.node1.test": { backend, "proxy-protocol": false } } });

  it.each([
    "localhost:25565",
    "aethera-mongo:27017",
    "aethera-app:3000",
    "aethera-router:25565",
    "x.evil.example:25565",
    "host.docker.internal:22",
    "10.0.0.5:25565",
    "[::1]:25565",
    "aethera-mc-p-s.evil.example:25565",
    "aethera-mc-P-s:25565",
    "aethera-mc-p_s:25565",
    "aethera-mc-:25565",
    "aethera-mc-p-s",
    "aethera-mc-p-s:0",
    "aethera-mc-p-s:65536",
    "aethera-mc-p-s:123456",
    "aethera-mc-p-s:+1",
    " aethera-mc-p-s:25565",
  ])("refuses the backend %s: only a server's container of this host and a port", (backend) => {
    expect(checkRoutesFile(withBackend(backend), DOMAIN)).toBe(
      "a.node1.test: the backend is not a server's container and a port",
    );
  });

  it.each(["aethera-mc-p-s:1", "aethera-mc-p-s:65535", "aethera-mc-my-project-survival-2:25570"])("takes the backend %s", (backend) => {
    expect(checkRoutesFile(withBackend(backend), DOMAIN)).toBeNull();
  });
});

describe("routes file: checking the route to CloudNet (#64)", () => {
  const BRIDGE = "172.17.0.1";
  const file = (...backends: string[]) =>
    JSON.stringify({ mappings: Object.fromEntries(backends.map((backend, i) => [`n${i}.node1.test`, { backend, "proxy-protocol": false }])) });
  const REFUSED = "n0.node1.test: the backend is not a server's container and a port";

  it("takes the bridge's own address with a port from 1024, and only when it is told that address", () => {
    expect(checkRoutesFile(file("172.17.0.1:44950", "aethera-mc-p-s:25565"), DOMAIN, BRIDGE)).toBeNull();
    expect(checkRoutesFile(file("172.17.0.1:1024"), DOMAIN, BRIDGE)).toBeNull();
    expect(checkRoutesFile(file("172.17.0.1:65535"), DOMAIN, BRIDGE)).toBeNull();
    expect(checkRoutesFile(file("172.17.0.1:44950"), DOMAIN)).toBe(REFUSED);
    expect(checkRoutesFile(file("172.17.0.1:44950"), DOMAIN, null)).toBe(REFUSED);
  });

  it("takes one such route, never two", () => {
    expect(checkRoutesFile(file("172.17.0.1:44950", "172.17.0.1:44951"), DOMAIN, BRIDGE)).toBe("More than one route to this machine");
  });

  it.each([
    "127.0.0.1:44950",
    "0.0.0.0:44950",
    "172.17.0.2:44950",
    "172.17.0.10:44950",
    "172x17x0x1:44950",
    "10.0.0.5:44950",
    "localhost:44950",
    "aethera-mongo:27017",
    "172.17.0.1:1023",
    "172.17.0.1:80",
    "172.17.0.1:65536",
    "172.17.0.1:044950",
    "172.17.0.1:",
    "172.17.0.1",
    "172.17.0.1:44950 ",
    "172.17.0.1:44950@x",
  ])("refuses %s", (backend) => {
    expect(checkRoutesFile(file(backend), DOMAIN, BRIDGE)).toBe(REFUSED);
  });

  it.each(["127.0.0.1", "0.0.0.0", "169.254.169.254", "255.255.255.255", "239.1.2.3", "::1", "localhost", ""])(
    "a bridge whose address is said to be %j opens no route to it",
    (bridge) => {
      expect(checkRoutesFile(file(`${bridge}:44950`), DOMAIN, bridge)).toBe(REFUSED);
    },
  );
});

describe("routes file: writing", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "routes-file-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const target = () => path.join(routerDir(dir), "routes", "routes.json");

  it("writes only when the bytes differ, as 0644 in 0755 folders", async () => {
    expect(await writeRoutesFile(dir, "one\n")).toBe(true);
    expect(await writeRoutesFile(dir, "one\n")).toBe(false);
    expect(await writeRoutesFile(dir, "two\n")).toBe(true);
    expect(await readFile(target(), "utf-8")).toBe("two\n");
    if (process.platform !== "win32") {
      expect((await stat(target())).mode & 0o777).toBe(0o644);
      expect((await stat(path.dirname(target()))).mode & 0o777).toBe(0o755);
      expect((await stat(routerDir(dir))).mode & 0o777).toBe(0o755);
    }
  });

  it("never writes through a link at routes/ or routes.json (Review Focus 3)", async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "routes-outside-"));
    try {
      await writeFile(path.join(outside, "routes.json"), "keep\n");
      await mkdir(routerDir(dir), { recursive: true });
      await symlink(outside, path.join(routerDir(dir), "routes"), "junction");
      await expect(writeRoutesFile(dir, "x\n")).rejects.toMatchObject({ code: "REFUSED", message: /is not a plain folder/ });
      expect(await readFile(path.join(outside, "routes.json"), "utf-8")).toBe("keep\n");

      await rm(path.join(routerDir(dir), "routes"), { recursive: true, force: true });
      await mkdir(path.dirname(target()), { recursive: true });
      await writeFile(path.join(outside, "target.json"), "keep\n");
      try {
        await symlink(path.join(outside, "target.json"), target(), "file");
      } catch {
        return; // a file link needs a privilege on Windows
      }
      await expect(writeRoutesFile(dir, "x\n")).rejects.toMatchObject({ code: "REFUSED", message: /is not a plain file/ });
      expect(await readFile(path.join(outside, "target.json"), "utf-8")).toBe("keep\n");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses a folder where the file belongs", async () => {
    await mkdir(target(), { recursive: true });
    await expect(writeRoutesFile(dir, "x\n")).rejects.toMatchObject({ code: "REFUSED", message: /is not a plain file/ });
  });

  // The router reads the file as user 65532: under a restrictive umask it must
  // still be 0644, in a 0755 folder, or the only sign is a restarting router.
  describe.skipIf(process.platform === "win32")("under umask 077 (#92)", () => {
    let umaskBefore: number;
    beforeEach(() => {
      umaskBefore = process.umask(0o077);
    });
    afterEach(() => {
      process.umask(umaskBefore);
    });
    const mode = async (p: string) => (await stat(p)).mode & 0o7777;

    it("writeWhole gives a file exactly the mode asked for, whatever the umask", async () => {
      await writeWhole(dir, "asked.json", "{}", { file: 0o644 });
      expect(await mode(path.join(dir, "asked.json"))).toBe(0o644);
      await writeWhole(dir, "private.json", "{}");
      expect(await mode(path.join(dir, "private.json"))).toBe(0o600);
      // Written again over a file of another mode: the new one has the mode asked for.
      await writeWhole(dir, "asked.json", "[]", { file: 0o644 });
      expect(await mode(path.join(dir, "asked.json"))).toBe(0o644);
    });

    it("writes routes.json as 0644 in a 0755 routes folder", async () => {
      expect(await writeRoutesFile(dir, "one\n")).toBe(true);
      expect(await mode(target())).toBe(0o644);
      expect(await mode(path.dirname(target()))).toBe(0o755);
    });

    it("gives a routes folder and file an earlier write left unreadable to the router their modes, and has the router read it again", async () => {
      await mkdir(path.dirname(target()), { recursive: true, mode: 0o700 });
      await writeFile(target(), "one\n", { mode: 0o600 });
      expect(await mode(target())).toBe(0o600);
      // The same bytes: the modes alone are made right, and the router is to read the file again.
      expect(await writeRoutesFile(dir, "one\n")).toBe(true);
      expect(await mode(target())).toBe(0o644);
      expect(await mode(path.dirname(target()))).toBe(0o755);
      expect(await readFile(target(), "utf-8")).toBe("one\n");
      // Nothing to make right any more.
      expect(await writeRoutesFile(dir, "one\n")).toBe(false);
    });

    it("changes no mode through a link put in place after the look: refused, the link's target as it was", async () => {
      const outside = await mkdtemp(path.join(os.tmpdir(), "routes-outside-"));
      try {
        await mkdir(path.join(outside, "inner"), { mode: 0o700 });
        await writeFile(path.join(outside, "inner", "routes.json"), "keep\n", { mode: 0o600 });
        await mkdir(routerDir(dir), { recursive: true });
        await symlink(path.join(outside, "inner"), path.dirname(target()));
        swapped.add(path.dirname(target()));
        await expect(writeRoutesFile(dir, "keep\n")).rejects.toMatchObject({ code: "REFUSED", message: /is not a plain folder/ });
        expect(await mode(path.join(outside, "inner"))).toBe(0o700);
        expect(await mode(path.join(outside, "inner", "routes.json"))).toBe(0o600);
      } finally {
        swapped.clear();
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  // What already stands in the router's folder is opened once, without following
  // a link or waiting on a pipe, read up to the largest file this host writes,
  // and kept only when it is the host's own file of one name (#92 review).
  describe.skipIf(process.platform === "win32")("what stands there already (#92 review)", () => {
    const mode = async (p: string) => (await stat(p)).mode & 0o7777;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it("reads routes.json on a handle that waits on no pipe: one put there after the look is refused at once", async () => {
      await mkdir(path.dirname(target()), { recursive: true });
      execFileSync("mkfifo", [target()]);
      const plain = path.join(dir, "plain");
      await writeFile(plain, "x");
      lookAlike.set(target(), plain);
      try {
        const outcome = await Promise.race([
          writeRoutesFile(dir, "one\n").then(
            () => "written",
            (err: Error) => err.message,
          ),
          sleep(2000).then(() => "hung"),
        ]);
        // A reader that waits on the pipe (the read before) is let go, so the test ends either way.
        const writer = await open(target(), constants.O_WRONLY | constants.O_NONBLOCK).catch(() => null);
        await writer?.close();
        expect(outcome).toMatch(/is not a plain file/);
      } finally {
        lookAlike.clear();
      }
    });

    it("writes a routes.json larger than any this host writes anew, without reading it", async () => {
      await mkdir(path.dirname(target()), { recursive: true });
      const big = await open(target(), "w");
      await big.truncate(3 * 1024 ** 3); // sparse: no disk is used
      await big.close();
      expect(await writeRoutesFile(dir, "one\n")).toBe(true);
      expect(await readFile(target(), "utf-8")).toBe("one\n");
    });

    it("writes a routes.json with a second name (a hard link) anew: the other file keeps its mode and bytes", async () => {
      const outside = await mkdtemp(path.join(os.tmpdir(), "routes-outside-"));
      try {
        const other = path.join(outside, "other.json");
        await writeFile(other, "one\n");
        await chmod(other, 0o600);
        await mkdir(path.dirname(target()), { recursive: true });
        await link(other, target());
        expect(await writeRoutesFile(dir, "one\n")).toBe(true);
        expect(await mode(other)).toBe(0o600);
        expect(await readFile(other, "utf-8")).toBe("one\n");
        expect((await stat(target())).nlink).toBe(1);
        expect(await mode(target())).toBe(0o644);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it("lets nobody but the host write in .aethera-router, and leaves it its mode otherwise", async () => {
      await mkdir(routerDir(dir), { recursive: true });
      await chmod(routerDir(dir), 0o777);
      await writeRoutesFile(dir, "one\n");
      expect(await mode(routerDir(dir))).toBe(0o755);
      await chmod(routerDir(dir), 0o700);
      await writeRoutesFile(dir, "two\n");
      expect(await mode(routerDir(dir))).toBe(0o700);
    });

    it.skipIf(process.getuid?.() !== 0)(
      "makes .aethera-router and routes/ another user owns the host's own, and writes a routes.json another user owns anew",
      async () => {
        await mkdir(path.dirname(target()), { recursive: true });
        await writeFile(target(), "one\n");
        await chmod(target(), 0o644);
        for (const p of [routerDir(dir), path.dirname(target()), target()]) await chown(p, 1000, 1000);
        // The same bytes: the router still reads it again, now the host's own file.
        expect(await writeRoutesFile(dir, "one\n")).toBe(true);
        for (const p of [routerDir(dir), path.dirname(target()), target()]) expect((await stat(p)).uid).toBe(0);
        expect(await mode(path.dirname(target()))).toBe(0o755);
        expect(await mode(target())).toBe(0o644);
        expect(await writeRoutesFile(dir, "one\n")).toBe(false);
      },
    );
  });
});
