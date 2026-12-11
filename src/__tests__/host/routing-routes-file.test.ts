import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, mkdir, writeFile, readFile, symlink, stat } from "node:fs/promises";
import { FakeRoutingDocker } from "./fixtures/fake-routing-docker";
import {
  buildRoutes,
  checkRoutesFile,
  writeRoutesFile,
  routerDir,
  ROUTES_FILE_MAX_BYTES,
} from "@/host/routing/routes-file";
import type { RouteReason } from "@/host/types";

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
});

describe("routes file: checking", () => {
  const good = { mappings: { "a.node1.test": { backend: "aethera-mc-p-a:25565", "proxy-protocol": false } } };
  it("accepts a good file", () => {
    expect(checkRoutesFile(JSON.stringify(good), DOMAIN)).toBeNull();
    expect(checkRoutesFile(JSON.stringify({ mappings: {} }), DOMAIN)).toBeNull();
  });
  it("refuses a file with a key beside mappings, 1001 routes, a host outside the domain, or more than 256 KiB", () => {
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
});
