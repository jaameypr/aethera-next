import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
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
import { filesStand, gathered, pieces, type FilesStand } from "./cloudnet-files-stand";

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

const FAST = { stopMs: 300, forceMs: 300, lookMs: 2, startMs: 30, retryMs: [5], giveUpAfter: 1000 };
const FAST_SAVING = { flushMs: 60, lookMs: 2, pollMs: 4, retryMs: [5] };

/** A runner's backups, as a start of it makes them. `files`: what the files helper does instead. */
async function runner(files: Record<string, unknown> = {}, more: { giveUpAfter?: number; control?: ServiceControl } = {}) {
  const log: string[] = [];
  const journal = new BackupJournal(dir);
  await journal.load();
  const store = new BackupStore(dir);
  await store.clean();
  const control = more.control ?? new ServiceControl({ call: (c) => cloudnet.call(c), follow: cloudnet.follow });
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
      free: client.free.bind(client),
      clear: client.clear.bind(client),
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
    timing: { ...FAST, ...(more.giveUpAfter !== undefined ? { giveUpAfter: more.giveUpAfter } : {}) },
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
    expect(made).toMatchObject({ saved: "saved", entries: 2, bytes: 5, skipped: 0, cut: 0 });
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

  const fetched = ["libraries", "versions", "cache"];
  /** A service's folder with what servers have there, and a loader an installer put there. */
  async function server(paper: boolean, ...loader: string[]) {
    for (const name of [".inject", "temp", ...fetched]) {
      await mkdir(path.join(stand.folder, name));
      await writeFile(path.join(stand.folder, name, `of-${name}.jar`), "x");
    }
    if (paper) await writeFile(path.join(stand.folder, "cache", "mojang_26.2.jar"), "x");
    if (loader.length) await mkdir(path.join(stand.folder, "libraries", ...loader), { recursive: true });
  }
  async function packedNames(): Promise<string> {
    cloudnet.add(S);
    const { backups, store } = await runner();
    await backups.create(S, ID);
    return gunzipSync(await gathered(store.read(await store.meta(ID)))).toString("latin1");
  }

  it("leaves out the libraries of a Paper server, which fetches them at each start", async () => {
    await server(true);
    const tar = await packedNames();
    expect(tar).toContain("world/level.dat");
    for (const name of [".inject", "temp", ...fetched]) expect(tar).not.toContain(`of-${name}`);
  });

  it.each<[string, boolean, string[]]>([
    ["nobody knows", false, []],
    ["Forge", false, ["net", "minecraftforge", "forge"]],
    ["NeoForge where a Paper server was before", true, ["net", "neoforged", "neoforge"]],
    ["Fabric", false, ["net", "fabricmc", "fabric-loader"]],
    ["Fabric where a Paper server was before", true, ["net", "fabricmc", "fabric-loader"]],
  ])("holds the libraries of a server that would not start without them: %s", async (_what, paper, loader) => {
    await server(paper, ...loader);
    const tar = await packedNames();
    for (const name of fetched) expect(tar).toContain(`${name}/of-${name}.jar`);
    for (const name of [".inject", "temp"]) expect(tar).not.toContain(`of-${name}`);
  });

  it("holds nothing of CloudNet's own folder, whose key would be in it, nor what CloudNet makes anew", async () => {
    cloudnet.add(S);
    for (const name of [".inject", "temp"]) {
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
    const { backups } = await runner({ measure: async () => ({ entries: 1, bytes: 2 ** 50 }) });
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
        close: () => {},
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
  /** What lies next to the folder goes after the restore is over: nothing waits for it. */
  const cleared = () => until(async () => (await beside()).length === 0);

  it("brings the old world back, and the server runs again", async () => {
    const { s, backups, journal } = await backedUp();
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    expect(await level()).toBe("day 1");
    expect((await readdir(stand.folder)).sort()).toEqual([".wrapper", "world"]);
    expect(s.running).toBe(true);
    expect(journal.now.restores).toEqual({});
    await cleared();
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

  it("leaves what the backup does not hold as it is, and replaces what it holds", async () => {
    for (const name of ["libraries", "cache", "versions"]) await mkdir(path.join(stand.folder, name));
    await writeFile(path.join(stand.folder, "cache", "mojang_26.2.jar"), "x");
    await writeFile(path.join(stand.folder, "libraries", "paper.jar"), "fetched");
    const { backups } = await backedUp();
    await backups.restore(S, ID);
    expect(await readFile(path.join(stand.folder, "libraries", "paper.jar"), "utf-8")).toBe("fetched");
    expect(await readFile(path.join(stand.folder, ".wrapper", "wrapper.json"), "utf-8")).toContain("secret");
  });

  it("brings back the libraries a server had, not those of another kind that was put there since", async () => {
    await mkdir(path.join(stand.folder, "libraries"));
    await mkdir(path.join(stand.folder, "versions"));
    await writeFile(path.join(stand.folder, "libraries", "loader.jar"), "old");
    await writeFile(path.join(stand.folder, "cache"), "old");
    const { backups } = await backedUp();
    await writeFile(path.join(stand.folder, "libraries", "loader.jar"), "new");
    await writeFile(path.join(stand.folder, "cache"), "new");
    await writeFile(path.join(stand.folder, "versions", "new.jar"), "new");
    await backups.restore(S, ID);
    expect(await readFile(path.join(stand.folder, "libraries", "loader.jar"), "utf-8")).toBe("old");
    // A file, and on Linux an empty folder, a rename replaces without a word.
    expect(await readFile(path.join(stand.folder, "cache"), "utf-8")).toBe("old");
    expect(await readdir(path.join(stand.folder, "versions"))).toEqual([]);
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
    await cleared();
    expect(journal.now.restores).toEqual({});
    expect(cloudnet.tasks.get("Survival")).toMatchObject({ maintenance: false });
  });

  it.each<[string, (bytes: Buffer) => Buffer]>([
    ["its last byte is another one", (bytes) => bytes.fill(bytes[bytes.byteLength - 1] ^ 1, bytes.byteLength - 1)],
    ["it is no gzip any more", (bytes) => bytes.fill(1, 0, 10)],
    ["its end is missing", (bytes) => bytes.subarray(0, bytes.byteLength - 20)],
  ])("does not stop the server for an archive that is damaged, and says that it is: %s", async (_, damage) => {
    const { s, backups } = await backedUp();
    const file = path.join(dir, `${ID}.tar.gz`);
    await writeFile(file, damage(await readFile(file)));
    await expect(backups.restore(S, ID)).rejects.toMatchObject({ code: "BACKUP_CHANGED" });
    expect(await level()).toBe("day 2, burnt down");
    expect(changes()).toEqual([]);
    expect(s.running).toBe(true);
    await cleared();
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
    await cleared();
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
    expect(journal.now.restores).toEqual({});
    await cleared();
  });

  it("puts the old files back, and the service runs, when CloudNet is restarted between the swap and the start", async () => {
    const { s } = await backedUp();
    const given = structuredClone(cloudnet.configuration(s));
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
    // From all CloudNet had said of it, though it was not to go with its stop.
    expect(cloudnet.posted.at(-1)).toEqual({ ...given, retryConfiguration: null });
    await cleared();
  });

  it("comes to an end when the service's game mode is gone meanwhile: nothing is left to start it as", async () => {
    await backedUp();
    const { backups, journal } = await runner({
      swap: async (name: string, backup: string) => {
        await stand.client.swap(name, backup);
        restarts();
        cloudnet.tasks.clear();
        cloudnet.refuseConfiguration = true;
      },
    });
    await expect(backups.restore(S, ID)).rejects.toThrow();
    await until(() => Object.keys(journal.now.restores).length === 0);
    expect(await level()).toBe("day 2, burnt down");
    await cleared();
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
    const full = await runner({ free: async () => 1000 });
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
      j.restores[S] = { backup: ID, made: MADE, run: true, back: false, settled: false, tries: 0 };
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
    await expect(next.backups.change(S, async () => {})).rejects.toThrow(/restored/);
    await expect(next.backups.create(S, ID2)).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    next.backups.recover();
    await until(() => s.running);
    await until(() => Object.keys(next.journal.now.restores).length === 0);
    expect(await level()).toBe(world);
    await cleared();
    expect(cloudnet.tasks.get("Survival")).toMatchObject({ maintenance: false });
    expect(next.journal.now.maintenance).toEqual({});
    await next.backups.change(S, async () => {});
  });

  const MADE = { task: "Survival", number: 1, node: "Node-1" };

  it("puts the old folder back where CloudNet made one of its own in the middle of the swap", async () => {
    const { s, journal, store } = await backedUp();
    const kept = await store.meta(ID);
    const tar = gunzipSync(await gathered(store.read(kept)));
    await stand.client.unpack(S, ID, { entries: kept.entries, bytes: kept.bytes }, pieces(tar));
    // Between the two renames somebody pressed start: the service runs, in a folder CloudNet made.
    await rename(stand.folder, path.join(stand.services, `.aethera-old-${ID}`));
    await mkdir(stand.folder);
    await writeFile(path.join(stand.folder, "eula.txt"), "fresh");
    await journal.change((j) => {
      j.restores[S] = { backup: ID, made: MADE, run: true, back: false, settled: false, tries: 0 };
    });
    let wrong = true;
    const next = await runner({
      settle: async (name: string, backup: string) => {
        if (wrong && s.running) {
          wrong = false;
          throw new HostError("BACKUP_BUSY", "The service runs in a folder that is not its own");
        }
        return stand.client.settle(name, backup);
      },
    });
    next.backups.recover();
    await until(() => Object.keys(next.journal.now.restores).length === 0);
    expect(cloudnet.commands).toEqual(["stop"]);
    expect(await level()).toBe("day 2, burnt down");
    expect(s.running).toBe(true);
    await cleared();
  });

  it("goes on where the node went down while the old folder was put back", async () => {
    const { s, journal } = await backedUp();
    s.running = false;
    await rename(stand.folder, path.join(stand.services, `.aethera-old-${ID}`));
    await journal.change((j) => {
      j.restores[S] = { backup: ID, made: MADE, run: true, back: true, settled: false, tries: 0 };
    });
    // The helper's own look at the folder, as on Linux: there is none.
    const next = await runner({ working: stand.client.working.bind(stand.client) });
    next.backups.recover();
    await until(() => Object.keys(next.journal.now.restores).length === 0);
    expect(s.running).toBe(true);
    expect(await level()).toBe("day 2, burnt down");
    await cleared();
  });

  it("is not held up by what cannot be removed next to the folder, and lets the service run", async () => {
    const { s } = await backedUp();
    const { backups, journal, log } = await runner({
      clear: async () => {
        throw new Error("Operation not permitted");
      },
    });
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    expect(await level()).toBe("day 1");
    expect(s.running).toBe(true);
    expect(journal.now.restores).toEqual({});
    expect(backups.busy).toBe(false);
    await backups.change(S, async () => {});
    await until(() => log.some((line) => line.includes("could not be removed")));
  });

  it("can mend a service whose folder a plugin nested deeper than the node reads", async () => {
    const { backups } = await backedUp();
    await mkdir(path.join(stand.folder, ...Array.from({ length: 130 }, () => "d")), { recursive: true });
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    expect((await readdir(stand.folder)).sort()).toEqual([".wrapper", "world"]);
    await cleared();
  });

  it("gives up on starting the service after enough tries, says so, and locks nothing any more", async () => {
    const { s } = await backedUp({ autoDelete: true });
    const { backups, journal, log } = await runner({}, { giveUpAfter: 3 });
    const real = cloudnet.call;
    cloudnet.call = async (c) => {
      if (c.path.includes("/create/") || c.path.includes("/cluster/")) return { status: 500, contentType: null, body: "" };
      return real(c);
    };
    await expect(backups.restore(S, ID)).rejects.toThrow();
    // The files are in place again, so they may be changed; and the runner may be replaced.
    expect(await level()).toBe("day 2, burnt down");
    expect(backups.busy).toBe(false);
    expect([Object.keys(journal.now.restores), await notedJobs(dir)]).toEqual([[S], []]);
    await backups.change(S, async () => {});
    await until(() => Object.keys(journal.now.restores).length === 0);
    expect((await backups.list()).left).toEqual([{ backup: ID, service: S, start: true, maintenance: null }]);
    expect(log.filter((line) => line.includes("given up"))).toHaveLength(1);
    expect((await runner()).journal.now.left[S]).toMatchObject({ backup: ID, start: true });
    // The next restore of the service is told nothing of it.
    cloudnet.call = real;
    cloudnet.services.set(S, s);
    cloudnet.start(s);
    await until(() => backups.create(S, ID2).then(() => true, () => false));
    await backups.restore(S, ID);
    expect((await backups.list()).left).toEqual([]);
  });

  it("gives up on ending the game mode's maintenance, and names the game mode", async () => {
    const { s } = await backedUp();
    cloudnet.tasks.set("Survival", { maintenance: false, minServiceCount: 1 });
    cloudnet.stuckMaintenance = true;
    const { backups, journal } = await runner({}, { giveUpAfter: 3 });
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    await until(() => Object.keys(journal.now.restores).length === 0);
    expect((await backups.list()).left).toEqual([{ backup: ID, service: S, start: false, maintenance: "Survival" }]);
    expect(journal.now.maintenance).toEqual({});
    expect(s.running).toBe(true);
    expect(await level()).toBe("day 1");
  });

  it("never gives up on a folder that is not in its place yet", async () => {
    const { s } = await backedUp();
    let refusals = 0;
    const { backups, journal } = await runner(
      {
        settle: async (name: string, backup: string) => {
          if (refusals++ < 30) throw new Error("not yet");
          return stand.client.settle(name, backup);
        },
      },
      { giveUpAfter: 1 },
    );
    expect(await backups.restore(S, ID)).toEqual({ started: true });
    await expect(backups.change(S, async () => {})).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    await until(() => Object.keys(journal.now.restores).length === 0);
    expect(refusals).toBe(31);
    expect(s.running).toBe(true);
    expect(journal.now.left).toEqual({});
  });

  it("waits longer for a CloudNet that does not answer than for one that refuses", async () => {
    const { s } = await backedUp();
    s.running = false;
    const { backups, journal } = await runner({}, { giveUpAfter: 3 });
    await journal.change((j) => {
      j.restores[S] = { backup: ID, made: MADE, run: true, back: false, settled: true, tries: 0 };
    });
    cloudnet.down = true;
    cloudnet.calls = [];
    backups.recover();
    await until(() => cloudnet.calls.length >= 12);
    cloudnet.down = false;
    await until(() => s.running);
    await until(() => Object.keys(journal.now.restores).length === 0);
    expect(journal.now.left).toEqual({});
  });

  it("touches nothing where CloudNet could not be kept from starting the service", async () => {
    const name = "~Sky-1";
    const s = cloudnet.add(name);
    await mkdir(path.join(stand.services, name));
    cloudnet.tasks.set("~Sky", { maintenance: false, minServiceCount: 1 });
    const { backups, journal } = await runner();
    await backups.create(name, ID);
    cloudnet.commands = [];
    await expect(backups.restore(name, ID)).rejects.toMatchObject({ code: "REFUSED" });
    expect(cloudnet.commands).toEqual([]);
    expect(s.running).toBe(true);
    expect(journal.now).toMatchObject({ restores: {}, maintenance: {} });
  });

  it("does not begin while a file of the service is being written, and no file is while it runs", async () => {
    const { backups } = await backedUp();
    let written!: () => void;
    const write = backups.change(S, () => new Promise<void>((resolve) => (written = resolve)));
    await expect(backups.restore(S, ID)).rejects.toMatchObject({ code: "FILES_CHANGING" });
    expect(await level()).toBe("day 2, burnt down");
    written();
    await write;
    const restoring = backups.restore(S, ID);
    await expect(backups.change(S, async () => {})).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    await restoring;
    await backups.change(S, async () => {});
  });

  it("has CloudNet make the service from all it was, and that goes nowhere else", async () => {
    const s = cloudnet.add(S, { autoDelete: true });
    // Through the runner's own relay, which leaves out of every answer to the panel what may be a secret.
    const server = http.createServer(async (req, res) => {
      const { pathname, searchParams } = new URL(req.url!, "http://x");
      if (pathname === "/api/v3/auth") return void res.end(JSON.stringify({ accessToken: { token: "t.o.k", expiresIn: 600_000 } }));
      const body = (await gathered(req)).toString();
      const answer = await cloudnet.call({
        method: req.method as never,
        path: pathname,
        query: Object.fromEntries(searchParams),
        ...(body ? { body: JSON.parse(body) } : {}),
      });
      res.statusCode = answer.status;
      res.end(answer.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const given = structuredClone(cloudnet.configuration(s));
      const kept: string[] = [];
      const one = await runner(
        {
          swap: async (name: string, backup: string) => {
            const file = path.join(dir, `${ID}.service.json`);
            expect(JSON.parse(await readFile(file, "utf-8"))).toEqual(given);
            if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
            kept.push(await readFile(path.join(dir, "under-way.json"), "utf-8"));
            return stand.client.swap(name, backup);
          },
        },
        { control: ServiceControl.to(url, async () => ({ user: "u", password: "p" })) },
      );
      const answers = [await one.backups.create(S, ID), await one.backups.restore(S, ID), await one.backups.list()];
      expect(cloudnet.posted).toEqual([{ ...given, retryConfiguration: null }]);
      expect(JSON.stringify(given)).toContain("hunter2");
      expect(kept).toHaveLength(1);
      expect(JSON.stringify([answers, one.log, kept, one.journal.now])).not.toContain("hunter2");
      // Gone once it is of no use any more.
      for (const name of await readdir(dir)) expect((await readFile(path.join(dir, name))).toString("latin1"), name).not.toContain("hunter2");
      expect(await ofBackup(ID)).toEqual([`${ID}.json`, `${ID}.tar.gz`]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("leaves no configuration behind that a killed runner kept", async () => {
    const { journal } = await backedUp();
    await journal.keepConfiguration(ID, { a: 1 });
    await journal.keepConfiguration(ID2, { b: 2 });
    await journal.change((j) => {
      j.restores[S] = { backup: ID2, made: MADE, run: true, back: false, settled: false, tries: 0 };
    });
    const next = new BackupJournal(dir);
    await next.load();
    expect(await next.configurationOf(ID)).toBeNull();
    expect(await next.configurationOf(ID2)).toEqual({ b: 2 });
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
    await expect(gathered(store.read(kept))).rejects.toMatchObject({ code: "BACKUP_CHANGED" });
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
