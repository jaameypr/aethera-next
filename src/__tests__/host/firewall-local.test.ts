import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createFirewallDocker, type FirewallDocker } from "@/host/firewall/docker";
import { createLocalFirewall, readFirewallStatus, type LocalFirewall } from "@/host/firewall";
import { FIREWALL_OFF } from "@/host/firewall/status";
import type { FirewallContainer } from "@/host/firewall/ports";
import { defaultLocalHostDeps } from "@/host/local/deps";
import type { DockerClient } from "@/host/local/docker-client";
import { FIREWALL_DIR, FIREWALL_FILE_MAX_BYTES, FIREWALL_PORTS_MAX, PORTS_FILE, STATUS_FILE } from "@/host/rules/firewall";

// The runner's side of the node's firewall: it keeps <data>/.aethera-firewall/
// ports.json in step with the ports its containers publish, which the
// firewall's sync on the node reads. Without Docker: a stand-in lists the
// containers and sends the events.

type DockerEvent = Parameters<Parameters<FirewallDocker["events"]>[0]>[0];

class FakeFirewallDocker implements FirewallDocker {
  containers: FirewallContainer[] = [];
  lists = 0;
  private listeners = new Set<(e: DockerEvent) => void>();

  async listAethera() {
    this.lists++;
    await new Promise<void>((resolve) => setImmediate(resolve));
    return structuredClone(this.containers);
  }

  events(onEvent: (e: DockerEvent) => void) {
    this.listeners.add(onEvent);
    return () => {
      this.listeners.delete(onEvent);
    };
  }

  emit(e: DockerEvent): void {
    for (const listener of this.listeners) listener(e);
  }
}

const serverLabels = (identifier: string) => ({
  "aethera.type": "minecraft",
  "aethera.project": "p1",
  "aethera.identifier": identifier,
});

function server(identifier: string, hostPort: number, more: FirewallContainer["bindings"] = []): FirewallContainer {
  return {
    name: `aethera-mc-p1-${identifier}`,
    labels: serverLabels(identifier),
    env: [],
    bindings: [{ containerPort: 25565, proto: "tcp", hostIp: "", hostPort: String(hostPort) }, ...more],
  };
}

const ROUTER: FirewallContainer = {
  name: "aethera-router",
  labels: { "aethera.type": "router" },
  env: [],
  bindings: [{ containerPort: 25565, proto: "tcp", hostIp: "", hostPort: "25565" }],
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const posix = process.platform !== "win32";

let dir: string;
let outside: string;
const dataDirBefore = process.env.AETHERA_DATA_DIR;
const made: LocalFirewall[] = [];

const folder = () => path.join(dir, FIREWALL_DIR);
const portsFile = () => path.join(folder(), PORTS_FILE);
const written = async () => JSON.parse(await readFile(portsFile(), "utf-8"));

function firewallOn(docker: FakeFirewallDocker): LocalFirewall {
  const firewall = createLocalFirewall(defaultLocalHostDeps, { docker });
  made.push(firewall);
  return firewall;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "firewall-local-"));
  outside = await mkdtemp(path.join(os.tmpdir(), "firewall-outside-"));
  process.env.AETHERA_DATA_DIR = dir;
});

afterEach(async () => {
  for (const firewall of made.splice(0)) firewall.stop();
  vi.restoreAllMocks();
  if (dataDirBefore === undefined) delete process.env.AETHERA_DATA_DIR;
  else process.env.AETHERA_DATA_DIR = dataDirBefore;
  await rm(dir, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("the runner's list of ports for the node's firewall", () => {
  it("writes the list on start, 0644 in a 0755 folder", async () => {
    const docker = new FakeFirewallDocker();
    docker.containers = [server("alpha", 25570, [{ containerPort: 19132, proto: "udp", hostIp: "", hostPort: "19132" }]), ROUTER];
    await firewallOn(docker).start();

    expect(await readFile(portsFile(), "utf-8")).toBe(
      '[{"port":25565,"proto":"tcp"},{"port":25570,"proto":"tcp"},{"port":19132,"proto":"udp"}]',
    );
    expect(await readdir(folder())).toEqual([PORTS_FILE]);
    if (posix) {
      expect((await stat(folder())).mode & 0o777).toBe(0o755);
      expect((await stat(portsFile())).mode & 0o777).toBe(0o644);
    }
  });

  it("writes an empty list when Aethera publishes nothing", async () => {
    await firewallOn(new FakeFirewallDocker()).start();
    expect(await readFile(portsFile(), "utf-8")).toBe("[]");
  });

  it("does not write again when the list is the same", async () => {
    const docker = new FakeFirewallDocker();
    docker.containers = [server("alpha", 25570), ROUTER];
    const firewall = firewallOn(docker);
    await firewall.start();
    const first = await stat(portsFile());
    await sleep(20);

    // Another server on the same port, a container not Aethera's, and RCON: the same list.
    docker.containers.push(server("bravo", 25570, [{ containerPort: 25575, proto: "tcp", hostIp: "", hostPort: "25575" }]));
    docker.containers.push({ name: "nginx", labels: {}, env: [], bindings: [{ containerPort: 80, proto: "tcp", hostIp: "", hostPort: "80" }] });
    await firewall.refresh();

    const second = await stat(portsFile());
    expect([second.ino, second.mtimeMs]).toEqual([first.ino, first.mtimeMs]);
    expect(docker.lists).toBe(2);
  });

  it("runs one refresh at a time", async () => {
    const docker = new FakeFirewallDocker();
    let running = 0;
    let most = 0;
    const list = docker.listAethera.bind(docker);
    docker.listAethera = async () => {
      running++;
      most = Math.max(most, running);
      try {
        await sleep(10);
        return await list();
      } finally {
        running--;
      }
    };
    const firewall = firewallOn(docker);
    docker.containers = [server("alpha", 25570)];
    const first = firewall.refresh();
    docker.containers = [server("alpha", 25571)];
    await Promise.all([first, firewall.refresh(), firewall.refresh()]);
    expect(most).toBe(1);
    expect(await written()).toEqual([{ port: 25571, proto: "tcp" }]);
  });

  it("writes once more after a burst of events for a server with a new port", async () => {
    const docker = new FakeFirewallDocker();
    docker.containers = [server("alpha", 25570)];
    const firewall = firewallOn(docker);
    await firewall.start();
    expect(docker.lists).toBe(1);

    docker.containers.push(server("bravo", 25571));
    for (let i = 0; i < 5; i++) docker.emit({ action: "create", labels: serverLabels("bravo") });
    await vi.waitFor(async () => expect(await written()).toContainEqual({ port: 25571, proto: "tcp" }));
    await sleep(100);
    expect(docker.lists).toBe(2);

    // At most once a second: two more events within it make one refresh, later.
    docker.containers.pop();
    docker.emit({ action: "destroy", labels: serverLabels("bravo") });
    docker.emit({ action: "destroy", labels: serverLabels("bravo") });
    await sleep(200);
    expect(docker.lists).toBe(2);
    await vi.waitFor(() => expect(docker.lists).toBe(3), { timeout: 2500 });
    await vi.waitFor(async () => expect(await written()).toEqual([{ port: 25570, proto: "tcp" }]));

    firewall.stop();
    docker.emit({ action: "create", labels: serverLabels("bravo") });
    await sleep(1200);
    expect(docker.lists).toBe(3);
  });

  it("ignores events of other containers", async () => {
    const docker = new FakeFirewallDocker();
    await firewallOn(docker).start();
    expect(docker.lists).toBe(1);

    docker.emit({ action: "create", labels: {} });
    docker.emit({ action: "create", labels: { "aethera.type": "port-probe" } });
    docker.emit({ action: "destroy", labels: { "aethera.type": "backup" } });
    await sleep(50);
    expect(docker.lists).toBe(1);

    // The router is Aethera's: its port is on the list.
    docker.containers = [ROUTER];
    docker.emit({ action: "create", labels: { "aethera.type": "router" } });
    await vi.waitFor(async () => expect(await written()).toEqual([{ port: 25565, proto: "tcp" }]));
    expect(docker.lists).toBe(2);
  });

  it("writes nothing through a link at .aethera-firewall or ports.json, and logs why", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const docker = new FakeFirewallDocker();
    docker.containers = [server("alpha", 25570)];
    const firewall = firewallOn(docker);
    await writeFile(path.join(outside, "keep"), "keep\n");

    // .aethera-firewall is a link: start says why, and nothing is written there.
    await symlink(outside, folder(), "junction");
    await expect(firewall.start()).rejects.toThrow(`${folder()} is not a plain folder`);
    expect(await readdir(outside)).toEqual(["keep"]);
    await rm(folder(), { recursive: true, force: true });
    expect(await readFile(path.join(outside, "keep"), "utf-8")).toBe("keep\n");

    // A file where .aethera-firewall belongs: an event's refresh logs why.
    await writeFile(folder(), "not a folder\n");
    docker.emit({ action: "create", labels: serverLabels("alpha") });
    await vi.waitFor(() =>
      expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${folder()} is not a plain folder`)),
    );
    expect(await readFile(folder(), "utf-8")).toBe("not a folder\n");
    await rm(folder());

    // A folder where ports.json belongs.
    await mkdir(portsFile(), { recursive: true });
    await expect(firewall.refresh()).rejects.toThrow(`${portsFile()} is not a plain file`);
    expect(await readdir(portsFile())).toEqual([]);
    await rm(portsFile(), { recursive: true });

    // ports.json is a link (a file link needs a privilege on Windows).
    await writeFile(path.join(outside, "target.json"), "keep\n");
    const fileLink = await symlink(path.join(outside, "target.json"), portsFile(), "file").then(
      () => true,
      () => false,
    );
    if (fileLink) {
      await expect(firewall.refresh()).rejects.toThrow(`${portsFile()} is not a plain file`);
      expect(await readFile(path.join(outside, "target.json"), "utf-8")).toBe("keep\n");
    }
  });

  it(`writes all ${FIREWALL_PORTS_MAX + 1} ports when the containers publish more than ${FIREWALL_PORTS_MAX}: refusing them is the sync's, whose status says why`, async () => {
    const docker = new FakeFirewallDocker();
    docker.containers = [server("alpha", 25570)];
    const firewall = firewallOn(docker);
    await firewall.start();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    docker.containers = Array.from({ length: FIREWALL_PORTS_MAX + 1 }, (_, i) => server(`s${i}`, 1000 + i));
    await firewall.refresh();

    const list = await written();
    expect(list).toHaveLength(FIREWALL_PORTS_MAX + 1);
    expect(list[0]).toEqual({ port: 1000, proto: "tcp" });
    expect(list[FIREWALL_PORTS_MAX]).toEqual({ port: 1000 + FIREWALL_PORTS_MAX, proto: "tcp" });
    expect(logged).not.toHaveBeenCalled();
  });
});

describe("the firewall's status, as the sync wrote it", () => {
  const statusFile = () => path.join(folder(), STATUS_FILE);
  const UNREADABLE = { ...FIREWALL_OFF, error: "The firewall's status file cannot be read" };
  /** status.json as the sync's python writes it: json.dumps' spaces, a newline at the end. */
  const SYNC_TEXT =
    '{"on": true, "ports": [{"port": 25565, "proto": "tcp"}, {"port": 19132, "proto": "udp"}], ' +
    '"sshPorts": [22, 2222], "appliedAt": "2026-12-13T10:00:00Z", "error": "ufw said\\nno"}\n';

  it("reads status.json; none is off; a link, a folder, 64 KiB + 1 or bad JSON is an error state", async () => {
    const firewall = firewallOn(new FakeFirewallDocker());
    // No folder, and a folder without the file: the firewall is off.
    expect(await firewall.status()).toEqual(FIREWALL_OFF);
    await mkdir(folder());
    expect(await readFirewallStatus(dir)).toEqual(FIREWALL_OFF);

    await writeFile(statusFile(), SYNC_TEXT);
    expect(await firewall.status()).toEqual({
      on: true,
      ports: [
        { port: 25565, proto: "tcp" },
        { port: 19132, proto: "udp" },
      ],
      sshPorts: [22, 2222],
      appliedAt: "2026-12-13T10:00:00Z",
      error: "ufw said no",
    });

    // Exactly 64 KiB is read; one byte more is not.
    await writeFile(statusFile(), SYNC_TEXT + " ".repeat(FIREWALL_FILE_MAX_BYTES - Buffer.byteLength(SYNC_TEXT)));
    expect((await firewall.status()).on).toBe(true);
    await writeFile(statusFile(), SYNC_TEXT + " ".repeat(FIREWALL_FILE_MAX_BYTES + 1 - Buffer.byteLength(SYNC_TEXT)));
    expect(await firewall.status()).toEqual(UNREADABLE);

    for (const bad of ["{", "", '{"on": true}', SYNC_TEXT.replace('"udp"', '"sctp"'), "null"]) {
      await writeFile(statusFile(), bad);
      expect(await firewall.status(), bad).toEqual(UNREADABLE);
    }

    // A folder where status.json belongs.
    await rm(statusFile());
    await mkdir(statusFile());
    expect(await firewall.status()).toEqual(UNREADABLE);
    await rm(statusFile(), { recursive: true });

    // status.json is a link (a file link needs a privilege on Windows).
    await writeFile(path.join(outside, "status.json"), SYNC_TEXT);
    const fileLink = await symlink(path.join(outside, "status.json"), statusFile(), "file").then(
      () => true,
      () => false,
    );
    if (fileLink) {
      expect(await firewall.status()).toEqual(UNREADABLE);
      await rm(statusFile());
    }

    // .aethera-firewall is a link, or a file.
    await rm(folder(), { recursive: true });
    await symlink(outside, folder(), "junction");
    expect(await firewall.status()).toEqual(UNREADABLE);
    await rm(folder(), { recursive: true, force: true });
    await writeFile(folder(), SYNC_TEXT);
    expect(await firewall.status()).toEqual(UNREADABLE);
  });

  it("never waits on a pipe in the file's place", async () => {
    if (!posix) return;
    await mkdir(folder());
    expect(spawnSync("mkfifo", [statusFile()]).status).toBe(0);
    expect(await readFirewallStatus(dir)).toEqual(UNREADABLE);
  });
});

describe("the firewall's Docker adapter", () => {
  const notFound = () => Object.assign(new Error("no such container"), { statusCode: 404 });

  it("reads port bindings, env and labels from Docker, and skips a container gone between list and inspect", async () => {
    const listContainers = vi.fn(async () => [{ Id: "a" }, { Id: "gone" }, { Id: "b" }, { Id: "c" }]);
    const inspects: Record<string, () => Promise<unknown>> = {
      a: async () => ({
        Name: "/aethera-mc-p1-alpha",
        Config: { Labels: serverLabels("alpha"), Env: ["SERVER_PORT=25566", "RCON_PORT=25580"] },
        HostConfig: {
          PortBindings: {
            "25566/tcp": [{ HostIp: "", HostPort: "25570" }, { HostIp: "127.0.0.1", HostPort: "25571" }],
            "19132/udp": [{ HostIp: "0.0.0.0", HostPort: "19132" }],
            "25580/tcp": null,
          },
        },
      }),
      gone: async () => Promise.reject(notFound()),
      b: async () => ({ Name: "/aethera-router", Config: { Labels: { "aethera.type": "router" } }, HostConfig: {} }),
      c: async () => ({ Name: "/odd", Config: null, HostConfig: { PortBindings: { "80/tcp": [{}] } } }),
    };
    const getContainer = vi.fn((id: string) => ({ inspect: inspects[id] }));
    const docker = createFirewallDocker({ listContainers, getContainer } as unknown as DockerClient);

    expect(await docker.listAethera()).toEqual([
      {
        name: "aethera-mc-p1-alpha",
        labels: serverLabels("alpha"),
        env: ["SERVER_PORT=25566", "RCON_PORT=25580"],
        bindings: [
          { containerPort: 25566, proto: "tcp", hostIp: "", hostPort: "25570" },
          { containerPort: 25566, proto: "tcp", hostIp: "127.0.0.1", hostPort: "25571" },
          { containerPort: 19132, proto: "udp", hostIp: "0.0.0.0", hostPort: "19132" },
        ],
      },
      { name: "aethera-router", labels: { "aethera.type": "router" }, env: [], bindings: [] },
      { name: "odd", labels: {}, env: [], bindings: [{ containerPort: 80, proto: "tcp", hostIp: "", hostPort: "" }] },
    ]);
    expect(listContainers).toHaveBeenCalledWith({ all: true, filters: { label: ["aethera.type"] } });
    expect(getContainer.mock.calls.map(([id]) => id)).toEqual(["a", "gone", "b", "c"]);

    // Any other failure is one.
    inspects.b = async () => Promise.reject(new Error("daemon away"));
    await expect(docker.listAethera()).rejects.toThrow("daemon away");
  });

  it("follows Docker's create and destroy events", async () => {
    const getEvents = vi.fn(async () => new PassThrough());
    const docker = createFirewallDocker({ getEvents } as unknown as DockerClient);
    const stop = docker.events(() => {});
    await vi.waitFor(() => expect(getEvents).toHaveBeenCalledWith({ filters: { type: ["container"], event: ["create", "destroy"] } }));
    stop();
  });
});
