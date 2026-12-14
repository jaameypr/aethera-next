import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createFirewallDocker, type FirewallDocker } from "@/host/firewall/docker";
import { createLocalFirewall, FIREWALL_RESYNC_MS, readFirewallStatus, type LocalFirewall } from "@/host/firewall";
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
  private reopeners = new Set<() => void>();

  async listAethera() {
    this.lists++;
    await new Promise<void>((resolve) => setImmediate(resolve));
    return structuredClone(this.containers);
  }

  events(onEvent: (e: DockerEvent) => void, onReopen?: () => void) {
    this.listeners.add(onEvent);
    if (onReopen) this.reopeners.add(onReopen);
    return () => {
      this.listeners.delete(onEvent);
      if (onReopen) this.reopeners.delete(onReopen);
    };
  }

  emit(e: DockerEvent): void {
    for (const listener of this.listeners) listener(e);
  }

  /** The event stream open again after it was away: the events meanwhile are lost. */
  reopen(): void {
    for (const reopener of this.reopeners) reopener();
  }
}

const serverLabels = (identifier: string) => ({
  "aethera.type": "minecraft",
  "aethera.project": "p1",
  "aethera.identifier": identifier,
});

function server(identifier: string, hostPort: number, more: FirewallContainer["bindings"] = [], running = true): FirewallContainer {
  return {
    name: `aethera-mc-p1-${identifier}`,
    labels: serverLabels(identifier),
    env: [],
    bindings: [{ containerPort: 25565, proto: "tcp", hostIp: "", hostPort: String(hostPort) }, ...more],
    running,
  };
}

const ROUTER: FirewallContainer = {
  name: "aethera-router",
  labels: { "aethera.type": "router" },
  env: [],
  bindings: [{ containerPort: 25565, proto: "tcp", hostIp: "", hostPort: "25565" }],
  running: true,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const posix = process.platform !== "win32";

let dir: string;
let outside: string;
const dataDirBefore = process.env.AETHERA_DATA_DIR;
const made: LocalFirewall[] = [];

const folder = () => path.join(dir, FIREWALL_DIR);
const portsFile = () => path.join(folder(), PORTS_FILE);
const written = async () => JSON.parse(await readFile(portsFile(), "utf-8")) as { ports: unknown[]; running: unknown[] };
/** The list in ports.json, without which of its ports run. */
const listed = async () => (await written()).ports;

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

    const list = '[{"port":25565,"proto":"tcp"},{"port":25570,"proto":"tcp"},{"port":19132,"proto":"udp"}]';
    expect(await readFile(portsFile(), "utf-8")).toBe(`{"ports":${list},"running":${list}}`);
    expect(await readdir(folder())).toEqual([PORTS_FILE]);
    if (posix) {
      expect((await stat(folder())).mode & 0o777).toBe(0o755);
      expect((await stat(portsFile())).mode & 0o777).toBe(0o644);
    }
  });

  it("writes an empty list when Aethera publishes nothing", async () => {
    await firewallOn(new FakeFirewallDocker()).start();
    expect(await readFile(portsFile(), "utf-8")).toBe('{"ports":[],"running":[]}');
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
    docker.containers.push({ name: "nginx", labels: {}, env: [], bindings: [{ containerPort: 80, proto: "tcp", hostIp: "", hostPort: "80" }], running: true });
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
    expect(await listed()).toEqual([{ port: 25571, proto: "tcp" }]);
  });

  it("writes once more after a burst of events for a server with a new port", async () => {
    const docker = new FakeFirewallDocker();
    docker.containers = [server("alpha", 25570)];
    const firewall = firewallOn(docker);
    await firewall.start();
    expect(docker.lists).toBe(1);

    docker.containers.push(server("bravo", 25571));
    for (let i = 0; i < 5; i++) docker.emit({ action: "create", labels: serverLabels("bravo") });
    await vi.waitFor(async () => expect(await listed()).toContainEqual({ port: 25571, proto: "tcp" }));
    await sleep(100);
    expect(docker.lists).toBe(2);

    // At most once a second: two more events within it make one refresh, later.
    docker.containers.pop();
    docker.emit({ action: "destroy", labels: serverLabels("bravo") });
    docker.emit({ action: "destroy", labels: serverLabels("bravo") });
    await sleep(200);
    expect(docker.lists).toBe(2);
    await vi.waitFor(() => expect(docker.lists).toBe(3), { timeout: 2500 });
    await vi.waitFor(async () => expect(await listed()).toEqual([{ port: 25570, proto: "tcp" }]));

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
    await vi.waitFor(async () => expect(await listed()).toEqual([{ port: 25565, proto: "tcp" }]));
    expect(docker.lists).toBe(2);
  });

  it("writes which of the ports run: a server that stops (die) leaves running but stays on the list, and joins it again when it starts", async () => {
    const docker = new FakeFirewallDocker();
    docker.containers = [server("alpha", 25570), server("bravo", 25571, [{ containerPort: 19132, proto: "udp", hostIp: "", hostPort: "19132" }], false)];
    await firewallOn(docker).start();
    const list = [
      { port: 25570, proto: "tcp" },
      { port: 25571, proto: "tcp" },
      { port: 19132, proto: "udp" },
    ];
    expect(await written()).toEqual({ ports: list, running: [{ port: 25570, proto: "tcp" }] });

    docker.containers[0].running = false;
    docker.emit({ action: "die", labels: serverLabels("alpha") });
    await vi.waitFor(async () => expect(await written()).toEqual({ ports: list, running: [] }));

    docker.containers[1].running = true;
    docker.emit({ action: "start", labels: serverLabels("bravo") });
    await vi.waitFor(async () => expect(await written()).toEqual({ ports: list, running: list.slice(1) }), { timeout: 2500 });
  });

  it("writes the list once the event stream is open again: a die missed while it was away does not wait 5 minutes", async () => {
    const docker = new FakeFirewallDocker();
    docker.containers = [server("alpha", 25570)];
    await firewallOn(docker).start();
    const list = [{ port: 25570, proto: "tcp" }];
    expect(await written()).toEqual({ ports: list, running: list });

    // Docker restarted with live-restore: the server died meanwhile, and no event says so.
    docker.containers[0].running = false;
    docker.reopen();
    await vi.waitFor(async () => expect(await written()).toEqual({ ports: list, running: [] }), { timeout: 2500 });
  });

  it("refreshes at most once a second through a crash loop's starts and stops", async () => {
    const docker = new FakeFirewallDocker();
    docker.containers = [server("alpha", 25570)];
    await firewallOn(docker).start();
    expect(docker.lists).toBe(1);

    // A start and a die every 20 ms for 2.2 s: refreshes at about 0, 1 and 2 s.
    const began = Date.now();
    while (Date.now() - began < 2200) {
      docker.containers[0].running = !docker.containers[0].running;
      docker.emit({ action: docker.containers[0].running ? "start" : "die", labels: serverLabels("alpha") });
      await sleep(20);
    }
    const refreshes = docker.lists - 1;
    expect(refreshes).toBeGreaterThanOrEqual(2);
    expect(refreshes).toBeLessThanOrEqual(3);
  });

  it(`writes the list again every ${FIREWALL_RESYNC_MS / 60_000} minutes: after a first refresh that failed, and for a container no event told of`, async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // Polled on real time: vi.waitFor would move the fake clock on.
    const until = async (check: () => Promise<boolean>) => {
      for (let tries = 0; !(await check()); tries++) {
        if (tries > 200) throw new Error("not in 2 s");
        await sleep(10);
      }
    };
    const has = (port: number) => async () =>
      (await readFile(portsFile(), "utf-8").catch(() => "")).includes(`{"port":${port},"proto":"tcp"}`);
    try {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const docker = new FakeFirewallDocker();
      const list = docker.listAethera.bind(docker);
      let away = true;
      docker.listAethera = async () => {
        if (away) {
          away = false;
          docker.lists++;
          throw new Error("daemon away");
        }
        return list();
      };
      docker.containers = [server("alpha", 25570)];
      const firewall = firewallOn(docker);
      await expect(firewall.start()).rejects.toThrow("daemon away");
      await expect(readFile(portsFile())).rejects.toThrow();

      vi.advanceTimersByTime(FIREWALL_RESYNC_MS);
      await until(has(25570));
      expect(await listed()).toEqual([{ port: 25570, proto: "tcp" }]);
      expect(docker.lists).toBe(2);

      // Created while Docker's event stream was down: no event tells of it.
      docker.containers.push(server("bravo", 25571));
      vi.advanceTimersByTime(FIREWALL_RESYNC_MS - 1);
      await sleep(50);
      expect(docker.lists).toBe(2);
      vi.advanceTimersByTime(1);
      await until(has(25571));
      expect(docker.lists).toBe(3);

      // Stopped: no more.
      firewall.stop();
      vi.advanceTimersByTime(FIREWALL_RESYNC_MS * 3);
      await sleep(50);
      expect(docker.lists).toBe(3);
    } finally {
      vi.useRealTimers();
    }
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

    const { ports, running } = await written();
    for (const list of [ports, running]) {
      expect(list).toHaveLength(FIREWALL_PORTS_MAX + 1);
      expect(list[0]).toEqual({ port: 1000, proto: "tcp" });
      expect(list[FIREWALL_PORTS_MAX]).toEqual({ port: 1000 + FIREWALL_PORTS_MAX, proto: "tcp" });
    }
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
    const listContainers = vi.fn(async () => [{ Id: "a" }, { Id: "gone" }, { Id: "b" }, { Id: "c" }, { Id: "d" }, { Id: "e" }]);
    const inspects: Record<string, () => Promise<unknown>> = {
      a: async () => ({
        Name: "/aethera-mc-p1-alpha",
        State: { Status: "running", Running: true },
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
      // Docker counts a container that waits to be restarted as Running: its ports are given up meanwhile.
      b: async () => ({ Name: "/aethera-router", State: { Status: "restarting", Running: true, Restarting: true }, Config: { Labels: { "aethera.type": "router" } }, HostConfig: {} }),
      c: async () => ({ Name: "/odd", Config: null, HostConfig: { PortBindings: { "80/tcp": [{}] } } }),
      d: async () => ({ Name: "/paused", State: { Status: "paused", Running: true, Paused: true }, Config: {}, HostConfig: {} }),
      e: async () => ({ Name: "/exited", State: { Status: "exited", Running: false }, Config: {}, HostConfig: {} }),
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
        running: true,
      },
      { name: "aethera-router", labels: { "aethera.type": "router" }, env: [], bindings: [], running: false },
      { name: "odd", labels: {}, env: [], bindings: [{ containerPort: 80, proto: "tcp", hostIp: "", hostPort: "" }], running: false },
      { name: "paused", labels: {}, env: [], bindings: [], running: true },
      { name: "exited", labels: {}, env: [], bindings: [], running: false },
    ]);
    expect(listContainers).toHaveBeenCalledWith({ all: true, filters: { label: ["aethera.type"] } });
    expect(getContainer.mock.calls.map(([id]) => id)).toEqual(["a", "gone", "b", "c", "d", "e"]);

    // Any other failure is one.
    inspects.b = async () => Promise.reject(new Error("daemon away"));
    await expect(docker.listAethera()).rejects.toThrow("daemon away");
  });

  it("follows Docker's create, destroy, start and die events, a line split across pieces too", async () => {
    const stream = new PassThrough();
    const getEvents = vi.fn(async () => stream);
    const docker = createFirewallDocker({ getEvents } as unknown as DockerClient);
    const seen: unknown[] = [];
    const stop = docker.events((e) => seen.push(e));
    await vi.waitFor(() =>
      expect(getEvents).toHaveBeenCalledWith({ filters: { type: ["container"], event: ["create", "destroy", "start", "die"] } }),
    );

    stream.write('{"Action":"create","Actor":{"Attributes":{"aethera.type":"minecraft"}}}\n{"Action":"st');
    stream.write('art","Actor":{"Attributes":{"aethera.type":"minecraft"}}}\n{"Action":"kill"}\nnot json\n');
    stream.write('{"Action":"die","Actor":{"Attributes":{"aethera.type":"router"}}}\n{"Action":"destroy"}\n');
    await vi.waitFor(() => expect(seen).toHaveLength(4));
    expect(seen).toEqual([
      { action: "create", labels: { "aethera.type": "minecraft" } },
      { action: "start", labels: { "aethera.type": "minecraft" } },
      { action: "die", labels: { "aethera.type": "router" } },
      { action: "destroy", labels: {} },
    ]);
    stop();
  });

  it("tells of each time the event stream is open again, not of its first opening", async () => {
    vi.useFakeTimers();
    try {
      const streams: PassThrough[] = [];
      const getEvents = vi.fn(async () => {
        const stream = new PassThrough();
        streams.push(stream);
        return stream;
      });
      const docker = createFirewallDocker({ getEvents } as unknown as DockerClient);
      const reopened = vi.fn();
      const stop = docker.events(() => undefined, reopened);
      await vi.advanceTimersByTimeAsync(0);
      expect(getEvents).toHaveBeenCalledTimes(1);
      expect(reopened).not.toHaveBeenCalled();

      streams[0].end();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(getEvents).toHaveBeenCalledTimes(2);
      expect(reopened).toHaveBeenCalledTimes(1);

      // Not while it cannot be opened; once, when it is.
      getEvents.mockRejectedValueOnce(new Error("daemon away"));
      streams[1].destroy(new Error("connection reset"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(getEvents).toHaveBeenCalledTimes(3);
      expect(reopened).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(getEvents).toHaveBeenCalledTimes(4);
      expect(reopened).toHaveBeenCalledTimes(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the event stream again after it ended (a Docker restart), and not after it was stopped", async () => {
    vi.useFakeTimers();
    try {
      const streams: PassThrough[] = [];
      const getEvents = vi.fn(async () => {
        const stream = new PassThrough();
        streams.push(stream);
        return stream;
      });
      const docker = createFirewallDocker({ getEvents } as unknown as DockerClient);
      const seen: unknown[] = [];
      const stop = docker.events((e) => seen.push(e));
      await vi.advanceTimersByTimeAsync(0);
      expect(getEvents).toHaveBeenCalledTimes(1);

      streams[0].end();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(getEvents).toHaveBeenCalledTimes(2);
      streams[1].write('{"Action":"die","Actor":{"Attributes":{"aethera.type":"minecraft"}}}\n');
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
    } finally {
      vi.useRealTimers();
    }
  });
});
