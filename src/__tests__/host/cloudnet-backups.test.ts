import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { HostError } from "@/host/errors";
import { readFacts, ServiceControl, taskOnConsole } from "@/host/cloudnet/backups/control";
import { ServiceBackups } from "@/host/cloudnet/backups/jobs";
import { BackupJournal, notedJobs } from "@/host/cloudnet/backups/journal";
import { Maintenance } from "@/host/cloudnet/backups/maintenance";
import { newLines, SavedListener, Saving } from "@/host/cloudnet/backups/saving";
import { BackupStore } from "@/host/cloudnet/backups/store";
import { BACKUP_JOBS_MAX } from "@/host/protocol/cloudnet-files";
import { FakeCloudnet, type FakeService } from "./fake-cloudnet";
import { filesStand, gathered, type FilesStand } from "./cloudnet-files-stand";

// Backups of static services on the node: the real files helper, store,
// journal and save flow, over a CloudNet that behaves as 4.0.0-RC17 did on a
// real node. What must hold whatever goes wrong: saving comes back on, a
// restore ends in one whole folder, and the service runs if it ran before.

const S = "Survival-1";
const ID = "a".repeat(24);
const ID2 = "b".repeat(24);

let stand: FilesStand;
let cloudnet: FakeCloudnet;
let dir: string;
let stop: AbortController;

beforeEach(async () => {
  stand = await filesStand();
  cloudnet = new FakeCloudnet();
  dir = path.join(stand.outside, "cloudnet-backups");
  stop = new AbortController();
  await mkdir(path.join(stand.folder, "world"));
  await writeFile(path.join(stand.folder, "world", "level.dat"), "day 1");
  await mkdir(path.join(stand.folder, ".wrapper"));
  await writeFile(path.join(stand.folder, ".wrapper", "wrapper.json"), '{"connectionKey":"secret"}');
});

afterEach(async () => {
  stop.abort();
  await stand.close();
});

const FAST = { stopMs: 300, forceMs: 300, lookMs: 2, startMs: 30, retryMs: [5] };
const FAST_SAVING = { flushMs: 60, lookMs: 2, pollMs: 4, retryMs: [5] };

/** A runner's backups, as a start of it makes them. `files`: what the files helper does instead. */
async function runner(files: Record<string, unknown> = {}) {
  const log: string[] = [];
  const journal = new BackupJournal(dir);
  await journal.load();
  const store = new BackupStore(dir);
  await store.clean();
  const control = new ServiceControl({ call: (c) => cloudnet.call(c), follow: cloudnet.follow });
  const own = { log: (line: string) => log.push(line), signal: stop.signal };
  const saving = new Saving({ control, journal, timing: FAST_SAVING, ...own });
  const client = stand.client;
  const backups = new ServiceBackups({
    store,
    journal,
    control,
    saving,
    maintenance: new Maintenance({ control, journal }),
    files: {
      measure: client.measure.bind(client),
      pack: client.pack.bind(client),
      unpack: client.unpack.bind(client),
      swapBack: client.swapBack.bind(client),
      settle: client.settle.bind(client),
      working: async (name: string) => cloudnet.processes(name),
      // As the helper refuses on Linux, where it sees the processes itself.
      swap: async (name: string, backup: string) => {
        if (cloudnet.services.get(name)?.running) throw new HostError("BACKUP_BUSY", "The service still runs in its folder");
        return client.swap(name, backup);
      },
      ...files,
    },
    timing: FAST,
    ...own,
  });
  return { backups, store, journal, saving, log };
}

const level = () => readFile(path.join(stand.folder, "world", "level.dat"), "utf-8");
const ofBackup = async (id: string) => (await readdir(dir)).filter((name) => name.startsWith(id));
const until = async (what: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 400; i++) {
    if (await what()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("It did not come to that");
};
/** What CloudNet was told about the service itself, besides its console. */
const changes = () => cloudnet.calls.filter((c) => c.startsWith("PATCH") || c.includes("/create/") || c.includes("/cluster/"));

describe("a backup of a running server", () => {
  it("has the server write its world and stop saving while the files are read, and saves again after", async () => {
    const s = cloudnet.add(S);
    const { backups, store, journal } = await runner();
    const made = await backups.create(S, ID);
    expect(cloudnet.commands).toEqual(["save-off", "save-all flush", "save-on"]);
    expect(s.saving).toBe(true);
    expect(made).toMatchObject({ saved: "saved", entries: 2, bytes: 5, skipped: 0 });
    const archive = await readFile(path.join(dir, `${ID}.tar.gz`));
    expect(made).toMatchObject({ size: archive.byteLength, sha256: createHash("sha256").update(archive).digest("hex") });
    expect(await store.list()).toEqual([{ ...made, backup: ID, service: S, createdAt: expect.any(Number) }]);
    expect(journal.now.saving).toEqual({});
    expect(cloudnet.following).toBe(0);
  });

  it("is noted on disk while it is made, for root, and no more after: also one a runner was killed in", async () => {
    cloudnet.add(S, { running: false });
    const seen: unknown[] = [];
    const { backups } = await runner({
      pack: async (name: string, parts: string[]) => {
        seen.push(await notedJobs(dir));
        return stand.client.pack(name, parts, true);
      },
    });
    expect(await notedJobs(dir)).toEqual([]);
    await backups.create(S, ID);
    expect(seen).toEqual([[{ service: S, work: "create" }]]);
    expect(await notedJobs(dir)).toEqual([]);

    const { journal } = await runner();
    await journal.change((j) => void j.creates.push(S));
    expect(await notedJobs(dir)).toEqual([{ service: S, work: "create" }]);
    expect((await runner()).journal.now.creates).toEqual([]);
    expect(await notedJobs(dir)).toEqual([]);
  });

  it("hears that the world is written from the server's last lines, where they cannot be followed", async () => {
    cloudnet.add(S);
    cloudnet.noLive = true;
    const { backups } = await runner();
    expect(await backups.create(S, ID)).toMatchObject({ saved: "saved" });
  });

  it("holds nothing of CloudNet's own folder, whose key would be in it, nor what a start makes anew", async () => {
    cloudnet.add(S);
    for (const name of [".inject", "libraries", "versions", "cache", "temp"]) {
      await mkdir(path.join(stand.folder, name));
      await writeFile(path.join(stand.folder, name, "left-out.jar"), "x");
    }
    await mkdir(path.join(stand.folder, "plugins", "cache"), { recursive: true });
    await writeFile(path.join(stand.folder, "plugins", "cache", "mine.yml"), "x");
    const { backups, store } = await runner();
    await backups.create(S, ID);
    const tar = gunzipSync(await gathered(store.read(await store.meta(ID)))).toString("latin1");
    expect(tar).toContain("world/level.dat");
    expect(tar).toContain("plugins/cache/mine.yml");
    expect(tar).not.toContain("left-out");
    expect(tar).not.toContain("wrapper");
    expect(tar).not.toContain("secret");
  });

  it("is made all the same when the server does not say that it saved, and says so", async () => {
    cloudnet.add(S, { mute: true });
    const { backups } = await runner();
    expect(await backups.create(S, ID)).toMatchObject({ saved: "unconfirmed" });
    expect(cloudnet.commands.at(-1)).toBe("save-on");
  });

  it("is not called saved when the server was restarted while its files were read", async () => {
    const s = cloudnet.add(S);
    const { backups } = await runner({
      pack: async (name: string, parts: string[]) => {
        s.connectedAt++;
        return stand.client.pack(name, parts, true);
      },
    });
    expect(await backups.create(S, ID)).toMatchObject({ saved: "unconfirmed" });
  });

  it("switches saving on again when the files cannot be read, and keeps nothing of it", async () => {
    const s = cloudnet.add(S);
    const { backups, journal } = await runner({
      pack: async () => {
        throw new Error("broken");
      },
    });
    await expect(backups.create(S, ID)).rejects.toThrow("broken");
    expect(s.saving).toBe(true);
    expect(journal.now.saving).toEqual({});
    expect(await ofBackup(ID)).toEqual([]);
    expect(backups.busy).toBe(false);
  });

  it("switches saving on as soon as CloudNet answers again, when it did not at the end", async () => {
    const s = cloudnet.add(S);
    const { backups, journal } = await runner({
      pack: async () => {
        cloudnet.down = true;
        throw new Error("broken");
      },
    });
    await expect(backups.create(S, ID)).rejects.toThrow("broken");
    expect(s.saving).toBe(false);
    expect(Object.keys(journal.now.saving)).toEqual([S]);
    cloudnet.down = false;
    await until(() => s.saving);
    await until(() => Object.keys(journal.now.saving).length === 0);
  });

  it("notes that saving is off before the server is told, and the next runner switches it on", async () => {
    const s = cloudnet.add(S);
    const first = await runner();
    const notes: unknown[] = [];
    cloudnet.onCommand = async (command) => {
      // On disk by now: the runner may be killed any moment.
      if (command === "save-off") notes.push(JSON.parse(await readFile(path.join(dir, "under-way.json"), "utf-8")));
    };
    // Killed while the files are read: nothing after it runs.
    await first.saving.off(S, s.uniqueId);
    expect(notes).toMatchObject([{ saving: { [S]: { uniqueId: s.uniqueId } } }]);
    expect(s.saving).toBe(false);

    cloudnet.down = true;
    const second = await runner();
    second.backups.recover();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(s.saving).toBe(false);
    cloudnet.down = false;
    await until(() => s.saving);
    await until(() => Object.keys(second.journal.now.saving).length === 0);
  });

  it("sends nothing to another run of the service: that one began with saving on", async () => {
    cloudnet.add(S);
    const first = await runner();
    await first.saving.off(S, "another-run");
    cloudnet.commands = [];
    const second = await runner();
    second.backups.recover();
    await until(() => Object.keys(second.journal.now.saving).length === 0);
    expect(cloudnet.commands).toEqual([]);
  });
});

describe("a backup of what saves no world", () => {
  it("sends a proxy no command", async () => {
    cloudnet.add("Proxy-1", { environment: "VELOCITY" });
    await mkdir(path.join(stand.services, "Proxy-1"));
    await writeFile(path.join(stand.services, "Proxy-1", "velocity.toml"), "x");
    const { backups } = await runner();
    expect(await backups.create("Proxy-1", ID)).toMatchObject({ saved: "none", entries: 1 });
    expect(cloudnet.commands).toEqual([]);
  });

  it("sends none to a service that is stopped, or that CloudNet does not list", async () => {
    const s = cloudnet.add(S, { running: false });
    const { backups } = await runner();
    expect(await backups.create(S, ID)).toMatchObject({ saved: "stopped" });
    cloudnet.services.clear();
    expect(await backups.create(S, ID2)).toMatchObject({ saved: "stopped" });
    expect(cloudnet.commands).toEqual([]);
    expect(s.running).toBe(false);
  });

  it("does not call one stopped that was started meanwhile", async () => {
    const s = cloudnet.add(S, { running: false });
    const { backups } = await runner({
      pack: async (name: string, parts: string[]) => {
        cloudnet.start(s);
        return stand.client.pack(name, parts, true);
      },
    });
    expect(await backups.create(S, ID)).toMatchObject({ saved: "unconfirmed" });
  });
});

describe("what is not backed up", () => {
  it("is a rotating service, one of another node, one without a folder, and any while CloudNet does not answer", async () => {
    const s = cloudnet.add(S, { static: false });
    const { backups } = await runner();
    await expect(backups.create(S, ID)).rejects.toMatchObject({ code: "REFUSED" });
    Object.assign(s, { static: true, node: "Node-2" });
    await expect(backups.create(S, ID)).rejects.toMatchObject({ code: "REFUSED", message: expect.stringMatching(/another node/) });
    await expect(backups.create("Lobby-1", ID)).rejects.toMatchObject({ code: "NOT_FOUND" });
    cloudnet.down = true;
    await expect(backups.create(S, ID)).rejects.toMatchObject({ code: "CLOUDNET_UNREACHABLE" });
    expect(cloudnet.commands).toEqual([]);
  });

  it("is a folder that holds too much, or that there is no room for: asked before the server is told anything", async () => {
    cloudnet.add(S);
    const { backups } = await runner({ measure: async () => ({ entries: 1, bytes: 2 ** 50, free: 0 }) });
    await expect(backups.create(S, ID)).rejects.toMatchObject({ code: "TOO_LARGE" });
    const { store } = await runner();
    await expect(store.assertRoom({ entries: 1, bytes: 2 ** 52 })).rejects.toMatchObject({ code: "NO_DISK_ROOM" });
    const full = await runner();
    full.store.assertRoom = async () => {
      throw new HostError("NO_DISK_ROOM", "full");
    };
    await expect(full.backups.create(S, ID)).rejects.toMatchObject({ code: "NO_DISK_ROOM" });
    expect(cloudnet.commands).toEqual([]);
  });

  it("is an archive a restore would refuse: the helper's word is not taken for it", async () => {
    cloudnet.add(S);
    const { backups, store } = await runner({
      pack: async () => ({
        bytes: (async function* () {
          yield Buffer.alloc(4096, 65);
          return { ok: true };
        })(),
      }),
    });
    await expect(backups.create(S, ID)).rejects.toMatchObject({ code: "REFUSED" });
    expect(await store.list()).toEqual([]);
    expect(await ofBackup(ID)).toEqual([]);
  });

  it("is none because its node got another name in CloudNet, as when it joined a cluster", async () => {
    const s = cloudnet.add(S);
    const { backups } = await runner();
    await backups.create(S, ID);
    cloudnet.node = s.node = "Node-2";
    expect(await backups.create(S, ID2)).toMatchObject({ saved: "saved" });
  });

  it("is one more while one of the service is under way, or enough others are", async () => {
    let go!: () => void;
    const held = new Promise<void>((resolve) => (go = resolve));
    for (const name of [S, "B-1", "C-1"]) {
      cloudnet.add(name, { running: false });
      await mkdir(path.join(stand.services, name), { recursive: true });
    }
    const { backups } = await runner({
      pack: async (name: string, parts: string[]) => {
        await held;
        return stand.client.pack(name, parts, true);
      },
    });
    const first = backups.create(S, ID);
    await expect(backups.create(S, ID2)).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    const second = backups.create("B-1", ID2);
    expect(BACKUP_JOBS_MAX).toBe(2);
    await expect(backups.create("C-1", "c".repeat(24))).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    expect((await backups.list()).running).toEqual([
      { backup: ID, service: S, work: "create" },
      { backup: ID2, service: "B-1", work: "create" },
    ]);
    await expect(backups.remove(ID)).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    expect(backups.busy).toBe(true);
    go();
    await Promise.all([first, second]);
    expect(backups.busy).toBe(false);
  });
});

describe("a restore", () => {
  async function backedUp(more: Partial<FakeService> = {}) {
    const s = cloudnet.add(S, more);
    const one = await runner();
    await one.backups.create(S, ID);
    await writeFile(path.join(stand.folder, "world", "level.dat"), "day 2, burnt down");
    await writeFile(path.join(stand.folder, "griefed.txt"), "x");
    cloudnet.calls = [];
    cloudnet.commands = [];
    return { s, ...one };
  }
  const beside = async () => (await readdir(stand.services)).filter((name) => name.startsWith("."));

  it("brings the old world back, and the server runs again", async () => {
    const { s, backups, journal } = await backedUp();
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    expect(await level()).toBe("day 1");
    expect((await readdir(stand.folder)).sort()).toEqual([".wrapper", "world"]);
    expect(s.running).toBe(true);
    expect(await beside()).toEqual([]);
    expect(journal.now.restores).toEqual({});
    // Told on its own console: a stop over REST holds up every other call, and `restart` destroys some services.
    expect(cloudnet.commands).toEqual(["stop"]);
    expect(changes()).toEqual([`PATCH /api/v3/service/${S}/lifecycle start`]);
  });

  it("ends a proxy with the word proxies take", async () => {
    cloudnet.add("Proxy-1", { environment: "VELOCITY" });
    await mkdir(path.join(stand.services, "Proxy-1"));
    const { backups } = await runner();
    await backups.create("Proxy-1", ID);
    expect(await backups.restore("Proxy-1", ID)).toEqual({ started: true });
    expect(cloudnet.commands).toEqual(["end"]);
  });

  it("has CloudNet end a server that does not stop by itself", async () => {
    const { s, backups } = await backedUp({ deaf: true });
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    expect(await level()).toBe("day 1");
    expect(s.running).toBe(true);
    expect(cloudnet.commands).toEqual(["stop"]);
    expect(changes()).toEqual([`PATCH /api/v3/service/${S}/lifecycle stop`, `PATCH /api/v3/service/${S}/lifecycle start`]);
  });

  it("leaves what a start makes anew as it is: no backup holds it", async () => {
    await mkdir(path.join(stand.folder, "libraries"));
    await writeFile(path.join(stand.folder, "libraries", "forge.jar"), "made once");
    const { backups } = await backedUp();
    await backups.restore(S, ID);
    expect(await readFile(path.join(stand.folder, "libraries", "forge.jar"), "utf-8")).toBe("made once");
    expect(await readFile(path.join(stand.folder, ".wrapper", "wrapper.json"), "utf-8")).toContain("secret");
  });

  it("replaces nothing before no process works in the folder any more", async () => {
    const { s } = await backedUp();
    const looks: number[] = [];
    s.lingers = 5;
    const { backups } = await runner({
      working: async (name: string) => {
        const n = cloudnet.processes(name);
        looks.push(n);
        if (n > 0 && !s.running) expect(await level()).toBe("day 2, burnt down");
        return n;
      },
    });
    await backups.restore(S, ID);
    expect(looks.filter((n) => n > 0)).toHaveLength(5);
    expect(await level()).toBe("day 1");
  });

  it("leaves a stopped service stopped", async () => {
    const { s, backups } = await backedUp();
    s.running = false;
    expect(await backups.restore(S, ID)).toEqual({ started: false });
    expect(await level()).toBe("day 1");
    expect(s.running).toBe(false);
  });

  it("works for one CloudNet does not list any more", async () => {
    const { backups } = await backedUp();
    cloudnet.services.clear();
    expect(await backups.restore(S, ID)).toEqual({ started: false });
    expect(await level()).toBe("day 1");
    expect(cloudnet.services.size).toBe(0);
  });

  it.each([false, true])("has CloudNet make a service again that went with its stop (by its console: %s)", async (byConsole) => {
    const { backups } = await backedUp({ autoDelete: true });
    cloudnet.refuseConfiguration = byConsole;
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    expect(await level()).toBe("day 1");
    expect(cloudnet.services.get(S)?.running).toBe(true);
  });

  it("keeps CloudNet from starting the service by itself meanwhile, by its game mode's maintenance", async () => {
    const { s, backups, journal } = await backedUp();
    cloudnet.tasks.set("Survival", { maintenance: false, minServiceCount: 1 });
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    expect(await level()).toBe("day 1");
    expect(s.running).toBe(true);
    expect(cloudnet.commands).toEqual(["stop"]);
    expect(cloudnet.switched).toEqual(["Survival true", "Survival false"]);
    expect(journal.now.maintenance).toEqual({});
  });

  it("leaves the maintenance alone that the owner switched on, and that of a game mode which starts nothing", async () => {
    const { backups } = await backedUp();
    cloudnet.tasks.set("Survival", { maintenance: true, minServiceCount: 1 });
    await backups.restore(S, ID);
    expect(cloudnet.tasks.get("Survival")).toMatchObject({ maintenance: true });
    cloudnet.tasks.set("Survival", { maintenance: false, minServiceCount: 0 });
    await backups.restore(S, ID);
    expect(cloudnet.switched).toEqual([]);
  });

  it("stops a service again that somebody starts by hand in between", async () => {
    const { s, backups } = await backedUp();
    cloudnet.rival = 2;
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    expect(await level()).toBe("day 1");
    expect(s.running).toBe(true);
  });

  it("gives up with everything as it was when the service never stays stopped", async () => {
    const { s, backups, journal } = await backedUp();
    cloudnet.tasks.set("Survival", { maintenance: false, minServiceCount: 1 });
    cloudnet.rival = Number.MAX_SAFE_INTEGER;
    await expect(backups.restore(S, ID)).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    expect(await level()).toBe("day 2, burnt down");
    expect(s.running).toBe(true);
    expect(await beside()).toEqual([]);
    expect(journal.now.restores).toEqual({});
    expect(cloudnet.tasks.get("Survival")).toMatchObject({ maintenance: false });
  });

  it("does not stop the server for an archive that is damaged", async () => {
    const { s, backups } = await backedUp();
    const file = path.join(dir, `${ID}.tar.gz`);
    const bytes = await readFile(file);
    bytes[bytes.byteLength - 1] ^= 1;
    await writeFile(file, bytes);
    await expect(backups.restore(S, ID)).rejects.toThrow();
    expect(await level()).toBe("day 2, burnt down");
    expect(changes()).toEqual([]);
    expect(s.running).toBe(true);
    expect(await beside()).toEqual([]);
  });

  it("puts the old files back and starts the service again when it could not be started with the new ones", async () => {
    const { s, backups } = await backedUp();
    const real = cloudnet.call;
    let failed = false;
    cloudnet.call = async (c) => {
      if (c.query.target !== "start" || failed) return real(c);
      failed = true;
      expect(await level()).toBe("day 1");
      return { status: 500, contentType: null, body: "" };
    };
    await expect(backups.restore(S, ID)).rejects.toThrow(/start/);
    expect(await level()).toBe("day 2, burnt down");
    expect(s.running).toBe(true);
    expect(await beside()).toEqual([]);
  });

  /** CloudNet goes down with all its services, and is back a little later: a stopped static service is in no list then. */
  const restarts = () => {
    cloudnet.down = true;
    cloudnet.services.clear();
    setTimeout(() => (cloudnet.down = false), 40);
  };

  it("ends in one whole folder, and the service runs, when CloudNet is restarted while the service is stopped", async () => {
    const { backups, journal } = await backedUp();
    cloudnet.onCommand = (command) => {
      if (command === "stop") restarts();
    };
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    expect(await level()).toBe("day 1");
    expect(cloudnet.services.get(S)?.running).toBe(true);
    expect(await beside()).toEqual([]);
    expect(journal.now.restores).toEqual({});
  });

  it("puts the old files back, and the service runs, when CloudNet is restarted between the swap and the start", async () => {
    await backedUp();
    const { backups, journal } = await runner({
      swap: async (name: string, backup: string) => {
        await stand.client.swap(name, backup);
        restarts();
      },
    });
    await expect(backups.restore(S, ID)).rejects.toMatchObject({ code: "CLOUDNET_UNREACHABLE" });
    // One of the two, and whole, at any moment of it.
    expect(["day 1", "day 2, burnt down"]).toContain(await level());
    await until(() => Object.keys(journal.now.restores).length === 0);
    expect(await level()).toBe("day 2, burnt down");
    expect(cloudnet.services.get(S)?.running).toBe(true);
    expect(await beside()).toEqual([]);
  });

  it("comes to an end when the service's game mode is gone meanwhile: nothing is left to start it as", async () => {
    await backedUp();
    const { backups } = await runner({
      swap: async (name: string, backup: string) => {
        await stand.client.swap(name, backup);
        restarts();
        cloudnet.tasks.clear();
        cloudnet.refuseConfiguration = true;
      },
    });
    await expect(backups.restore(S, ID)).rejects.toThrow();
    await until(() => !backups.busy);
    expect(await level()).toBe("day 2, burnt down");
    expect(await beside()).toEqual([]);
  });

  it("says that the server does not run when CloudNet took the start and did not carry it out", async () => {
    const { s, backups } = await backedUp();
    cloudnet.refuseStart = true;
    expect(await backups.restore(S, ID)).toEqual({ started: false });
    expect(await level()).toBe("day 1");
    expect(s.running).toBe(false);
  });

  it("is refused for another service's backup, one that is gone, and a disk without room", async () => {
    const { backups } = await backedUp();
    cloudnet.add("Other-1");
    await mkdir(path.join(stand.services, "Other-1"));
    await expect(backups.restore("Other-1", ID)).rejects.toMatchObject({ code: "REFUSED" });
    await expect(backups.restore(S, ID2)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const full = await runner({ measure: async () => ({ entries: 2, bytes: 5, free: 1000 }) });
    await expect(full.backups.restore(S, ID)).rejects.toMatchObject({ code: "NO_DISK_ROOM" });
    expect(await level()).toBe("day 2, burnt down");
    expect(changes()).toEqual([]);
  });

  it.each([
    ["before the folders were swapped", false, "day 2, burnt down"],
    ["after it", true, "day 1"],
  ])("that a killed runner left in the middle is brought to its end by the next: %s", async (_when, swapped, world) => {
    const { s, journal, store } = await backedUp();
    // What the runner had done when it was killed.
    const kept = await store.meta(ID);
    const tar = gunzipSync(await gathered(store.read(kept)));
    await journal.change((j) => {
      j.restores[S] = { backup: ID, made: { task: "Survival", number: 1, node: "Node-1" }, run: true, back: false };
      j.maintenance.Survival = [S];
    });
    cloudnet.tasks.set("Survival", { maintenance: true, minServiceCount: 1 });
    const bytes = (async function* () {
      yield tar;
    })();
    await stand.client.unpack(S, ID, { entries: kept.entries, bytes: kept.bytes }, bytes);
    s.running = false;
    if (swapped) await stand.client.swap(S, ID);

    const next = await runner();
    expect((await next.backups.list()).running).toEqual([{ backup: ID, service: S, work: "restore" }]);
    expect(() => next.backups.assertKept(S)).toThrow(/restored/);
    await expect(next.backups.create(S, ID2)).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    next.backups.recover();
    await until(() => s.running);
    await until(() => Object.keys(next.journal.now.restores).length === 0);
    expect(await level()).toBe(world);
    expect(await beside()).toEqual([]);
    expect(cloudnet.tasks.get("Survival")).toMatchObject({ maintenance: false });
    expect(next.journal.now.maintenance).toEqual({});
    expect(() => next.backups.assertKept(S)).not.toThrow();
  });
});

describe("the backups on the node", () => {
  it("are not removed while they are read, and gone after", async () => {
    cloudnet.add(S);
    const { backups, store } = await runner();
    await backups.create(S, ID);
    await store.using(ID, async () => {
      await expect(backups.remove(ID)).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    });
    await backups.remove(ID);
    await backups.remove(ID);
    expect(await store.list()).toEqual([]);
    expect(await ofBackup(ID)).toEqual([]);
  });

  it("are none without their description, and a runner that starts clears those away", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${ID}.part`), "x");
    await writeFile(path.join(dir, `${ID2}.tar.gz`), "x");
    await writeFile(path.join(dir, "note.txt"), "the owner's");
    const { store } = await runner();
    expect(await store.list()).toEqual([]);
    expect(await readdir(dir)).toEqual(["note.txt"]);
  });

  it("end a download with an error when their bytes are other ones", async () => {
    cloudnet.add(S);
    const { backups, store } = await runner();
    await backups.create(S, ID);
    const kept = await store.meta(ID);
    expect((await gathered(store.read(kept))).byteLength).toBe(kept.size);
    await writeFile(path.join(dir, `${ID}.tar.gz`), Buffer.alloc(kept.size, 1));
    await expect(gathered(store.read(kept))).rejects.toThrow(/damaged/);
  });

  it("are not begun where their folder cannot be written: the server is told nothing", async () => {
    cloudnet.add(S);
    const { backups } = await runner();
    // A file in its place.
    await writeFile(dir, "x");
    await expect(backups.create(S, ID)).rejects.toThrow();
    expect(cloudnet.commands).toEqual([]);
    await rm(dir);
  });
});

describe("a server's word that it saved", () => {
  const heard = (...lines: string[]) => {
    const listener = new SavedListener();
    for (const line of lines) listener.take(line);
    return listener.done;
  };
  const SAVING = "[15:40:08 INFO]: Saving the game (this may take a moment!)";

  // As Paper and Fabric wrote them under CloudNet, and as other loggers do.
  it.each([
    "[16:13:04 INFO]: [15.12 16:13:04.854] INFO : Saved the game",
    "[16:23:33] [Server thread/INFO]: Saved the game",
    "[15:40:10 INFO]: Saved the game",
    "[15:40:10] [Server thread/INFO] [minecraft/MinecraftServer]: Saved the game",
    "[15:40:10] [Server thread/INFO]: Saved the world",
    "\u001b[0m[15:40:10 INFO]: Saved the game",
  ])("is taken: %s", (line) => expect(heard(SAVING, line)).toBe(true));

  it.each([
    "[15:40:10 INFO]: <Steve> Saved the game",
    "[15:40:10] [Async Chat Thread - #0/INFO]: <Steve> Saved the game",
    "[15:40:10 INFO]: [Steve] Saved the game",
    "[15:40:10 INFO]: [Steve: Saved the game]",
    "[15:40:10 INFO]: Steve: Saved the game",
    "[15:40:10 INFO]: [Not Secure] [Server] Saved the game",
    "[15:40:10 INFO]: Saved the gamemode of Steve",
    "Saved the game",
  ])("is not: %s", (line) => expect(heard(SAVING, line)).toBe(false));

  it("is about the save that was asked for, not one that was under way before", () => {
    const saved = "[15:40:10 INFO]: Saved the game";
    expect(heard(saved)).toBe(false);
    expect(heard(saved, SAVING)).toBe(false);
    expect(heard(saved, SAVING, "[15:40:11 INFO]: ThreadedAnvilChunkStorage (world): All chunks are saved")).toBe(false);
    expect(heard(saved, SAVING, saved)).toBe(true);
  });

  it("counts only when it is new", () => {
    expect(newLines(["a", "b", "c"], ["b", "c", "d"])).toEqual(["d"]);
    expect(newLines(["a", "b"], ["a", "b"])).toEqual([]);
    expect(newLines([], ["a"])).toEqual(["a"]);
    expect(newLines(["a"], ["x", "y"])).toEqual(["x", "y"]);
    expect(newLines(["a", "a"], ["a", "a", "a"])).toEqual(["a"]);
  });
});

describe("what the runner reads of a service", () => {
  const service = (task: string, nr: number) => ({
    lifeCycle: "RUNNING",
    connectedTime: 1,
    configuration: {
      staticService: true,
      serviceId: {
        taskName: task,
        nameSplitter: "-",
        taskServiceId: nr,
        uniqueId: "u",
        nodeUniqueId: "Node-1",
        environmentName: "VELOCITY",
      },
    },
  });

  it("is refused when it is another service's, or none", async () => {
    const control = new ServiceControl({
      call: async () => ({ status: 200, contentType: null, body: JSON.stringify(service("Survival", 2)) }),
      follow: async () => null,
    });
    await expect(control.facts(S)).rejects.toThrow(/does not read/);
    expect((await control.facts("Survival-2"))?.uniqueId).toBe("u");
    for (const bad of [null, {}, [], { lifeCycle: "RUNNING" }, { ...service("a", 1), configuration: {} }]) {
      expect(() => readFacts(bad)).toThrow();
    }
  });

  it("names only a service in its path", async () => {
    const control = new ServiceControl({ call: cloudnet.call, follow: cloudnet.follow });
    for (const name of ["..", "a/b-1", "a?b-1", ".x-1", ""]) await expect(control.facts(name)).rejects.toThrow();
    expect(cloudnet.calls).toEqual([]);
  });

  it("names one game mode on CloudNet's console, which reads the name as a pattern", () => {
    expect(taskOnConsole("Survival")).toBe("Survival");
    expect(taskOnConsole("a.b")).toBe("a[.]b");
    for (const task of ["*", "a b", "a|b", "Lobby*", "a;b", "", "-x"]) expect(taskOnConsole(task), task).toBeNull();
  });
});
