import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { parseCloudnetUpdateResult, placedFiles, releaseDigest, type CloudnetRelease, type PlacedFile } from "@/host/protocol/cloudnet-releases";
import { KEPT_FOLDER, makeReady, raiseStopTime, swapBack, swapIn } from "@/host/cloudnet/helper/cloudnet-files";
import { runCloudnetUpdate, versionOf, type CloudnetUpdateSystem } from "@/host/cloudnet/helper/cloudnet-update";
import { readLastCloudnetUpdate, readWork, stageCloudnetUpdate, workFolder, writeWork } from "@/host/cloudnet/helper/cloudnet-work";
import { updateFolder } from "@/host/cloudnet/helper/update";
import { CloudnetUpdates, fetchCloudnet, updateByHand } from "@/host/cloudnet/cloudnet-update";
import { BackupJournal } from "@/host/cloudnet/backups/journal";
import { localRest, type LocalRest } from "@/host/cloudnet/local-rest";
import { removeTree } from "@/host/cloudnet/remove-tree";
import { asCloudnetTakesIt } from "@/host/cloudnet/service-configuration";
import { unzipOne } from "@/host/cloudnet/unzip";

// An update of CloudNet itself (#65), from the runner's download to the end:
// only the files this build pins are ever put in place, nothing older comes
// back, and whatever goes wrong, the CloudNet before runs again with its
// settings and its database as they were.

const linux = process.platform === "linux";
/** As CloudNet's user, who may be kept from a file: root never is. */
const asUser = linux && process.getuid?.() !== 0;
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const OLD = "4.0.0-RC16";
const NEW = "4.0.0-RC17";
const ID = "abcdef0123456789";

/** A zip with `name`, deflated, after another file. */
function zipOf(name: string, data: Buffer): Buffer {
  const one = (file: string, content: Buffer, offset: number) => {
    const packed = deflateRawSync(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(file.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(content.length, 24);
    entry.writeUInt16LE(file.length, 28);
    entry.writeUInt32LE(offset, 42);
    return { local: Buffer.concat([local, Buffer.from(file), packed]), entry: Buffer.concat([entry, Buffer.from(file)]) };
  };
  const a = one("start.sh", Buffer.from("#!/bin/sh\n"), 0);
  const b = one(name, data, a.local.length);
  const list = Buffer.concat([a.entry, b.entry]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(2, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(a.local.length + b.local.length, 16);
  return Buffer.concat([a.local, b.local, list, end]);
}

const jar = (version: string, name: string) => Buffer.from(`${name} of ${version}\n`.repeat(50));
const NAMES = ["launcher.jar", "cloudnet.jar", "modules/CloudNet-Rest.jar", "modules/CloudNet-Bridge.jar"];
/** Downloads by their address, and the release that pins them. */
function releaseOf(version: string): { release: CloudnetRelease; downloads: Map<string, Buffer> } {
  const downloads = new Map<string, Buffer>();
  const files = NAMES.map((to) => {
    const inner = jar(version, to);
    const zip = to === "launcher.jar";
    const data = zip ? zipOf("launcher.jar", inner) : inner;
    const url = `https://example.com/${version}/${to}`;
    downloads.set(url, data);
    return {
      name: path.posix.basename(to) + (zip ? ".zip" : ""),
      url,
      sha256: sha256(data),
      to: zip ? "zip:launcher.jar" : to,
      ...(zip ? { inner: sha256(inner) } : {}),
    };
  });
  return { release: { version, files }, downloads };
}
const { release: NEW_RELEASE, downloads } = releaseOf(NEW);
const RELEASES = [releaseOf(OLD).release, NEW_RELEASE];
const fetchOf = (over: Record<string, Buffer | number> = {}) =>
  vi.fn(async (url: string | URL | Request) => {
    const said = over[String(url)] ?? downloads.get(String(url)) ?? 404;
    return typeof said === "number" ? new Response("", { status: said }) : new Response(new Uint8Array(said));
  }) as unknown as typeof fetch;

let root: string;
let dir: string; // /opt/cloudnet
let helperDir: string;
let runnerDir: string; // the runner's folder `cloudnet`
let installed: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-own-update-"));
  dir = path.join(root, "opt-cloudnet");
  helperDir = path.join(root, "helper");
  runnerDir = path.join(root, "runner", "cloudnet");
  installed = OLD;
  for (const folder of [
    path.join(dir, "modules", "CloudNet-Rest"),
    path.join(dir, "local", "database"),
    path.join(dir, "local", "services", "Survival-1"),
    helperDir,
    path.dirname(runnerDir),
  ]) {
    await mkdir(folder, { recursive: true });
  }
  for (const name of NAMES) await writeFile(path.join(dir, name), jar(OLD, name));
  await writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ maxMemory: 4096, processTerminationTimeoutSeconds: 5, ipAliases: { public: "0.0.0.0" } }),
  );
  await writeFile(path.join(dir, "launcher.cnl"), "var cloudnet.dev true\n");
  await writeFile(path.join(dir, "modules", "CloudNet-Rest", "config.json"), "{}");
  await writeFile(path.join(dir, "local", "database", "00.xd"), "the database");
  await writeFile(path.join(dir, "local", "services", "Survival-1", "level.dat"), "a world");
});

afterEach(async () => {
  // Also what a test that failed left closed.
  await removeTree(root);
});

const versionThere = () => {
  const said = readFileSync(path.join(dir, "cloudnet.jar"), "utf-8");
  return said.startsWith("cloudnet.jar of ") ? said.slice("cloudnet.jar of ".length, said.indexOf("\n")) : "?";
};
const service = (name: string, o: { isStatic?: boolean; state?: string; node?: string } = {}) => {
  const at = name.lastIndexOf("-");
  return {
    lifeCycle: o.state ?? "RUNNING",
    configuration: {
      serviceId: { taskName: name.slice(0, at), nameSplitter: "-", taskServiceId: Number(name.slice(at + 1)), nodeUniqueId: o.node ?? "Node-1" },
      staticService: o.isStatic ?? true,
      processConfig: { jvmOptions: ["-Dmine=1"] },
      retryConfiguration: { maxRetries: 0, backoffStrategy: [], eventReceivers: {} },
    },
  };
};

/**
 * CloudNet as the update meets it: started it answers as the jar that lies
 * there (unless `answers` says otherwise), knows no service but those its
 * tasks want, and makes those it is asked for.
 */
function machine(
  o: { services?: ReturnType<typeof service>[]; wanted?: string[]; answers?: (version: string) => string | null; refuses?: string[]; cluster?: unknown; free?: number; list?: "broken" } = {},
) {
  const events: string[] = [];
  let up = true;
  let services = o.services ?? [];
  const system = {
    stopCloudnet: vi.fn(async () => {
      events.push("stop");
      up = false;
      services = [];
    }),
    startCloudnet: vi.fn(async () => {
      events.push(`start ${versionThere()}`);
      up = true;
      services = (o.wanted ?? []).map((name) => service(name));
      // A new CloudNet writes its own form of what it finds.
      if (versionThere() === NEW) {
        await writeFile(path.join(dir, "local", "database", "00.xd"), "in the new form");
        await writeFile(path.join(dir, "config.json"), "{}");
      }
    }),
    files: {
      makeReady: ({ id, staged, files }) => makeReady({ dir, id, staged, files, ...(o.free !== undefined ? { free: async () => o.free! } : {}) }),
      swapIn: ({ id, staged, files }) => swapIn({ dir, id, staged, files }),
      swapBack: ({ id }) => swapBack({ dir, id }),
      raiseStopTime: () => raiseStopTime(dir),
    },
  } satisfies CloudnetUpdateSystem;
  const call = vi.fn(async (method: string, at: string, body?: unknown): Promise<unknown> => {
    if (method === "POST") events.push(`${method} ${at}`);
    const version = up ? (o.answers ?? ((v: string) => v))(versionThere()) : null;
    if (version === null) throw new Error("not there");
    const m = /^(\d+)\.(\d+)\.(\d+)-(\w+)$/.exec(version)!;
    if (at === "/api/v3/node") {
      return {
        version: { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), versionType: m[4] },
        lastNodeInfoSnapshot: { node: { uniqueId: "Node-1" } },
      };
    }
    if (at === "/api/v3/service") {
      if (o.list === "broken") throw new Error("CloudNet answered more than 16777216 bytes");
      return { services };
    }
    if (at === "/api/v3/cluster") return o.cluster ?? { nodes: [{ node: { uniqueId: "Node-1" }, local: true, state: "READY" }] };
    if (at.startsWith("/api/v3/service/create/serviceConfig")) {
      const { serviceId: id, retryConfiguration: retry } = body as ReturnType<typeof service>["configuration"];
      // As the real one refuses what it gave itself.
      if (retry && retry.maxRetries < 1) throw new Error("CloudNet answered 400");
      const name = `${id.taskName}-${id.taskServiceId}`;
      if (o.refuses?.includes(name)) throw new Error("400");
      services.push(service(name));
      return {};
    }
    return null;
  });
  return { system, call, rest: { call } as LocalRest, events };
}

/** The runner's downloaded files, as the helper finds them. */
const download = () => fetchCloudnet({ release: NEW_RELEASE, dir: runnerDir, fetch: fetchOf() });
const startUnit = vi.fn(async () => {});
const stage = (over: Partial<Parameters<typeof stageCloudnetUpdate>[0]> = {}) =>
  stageCloudnetUpdate({
    id: ID,
    version: NEW,
    helperDir,
    installed: async () => installed,
    source: () => updateFolder(runnerDir),
    startUnit,
    releases: RELEASES,
    ...over,
  });
const update = (m: ReturnType<typeof machine>, over: Partial<Parameters<typeof runCloudnetUpdate>[0]> = {}) =>
  runCloudnetUpdate({
    helperDir,
    installed: async () => installed,
    saveVersion: async (v) => {
      installed = v;
    },
    system: m.system,
    rest: m.rest,
    signal: new AbortController().signal,
    releases: RELEASES,
    waitMs: 200,
    pollMs: 5,
    ...over,
  });
const ready = async () => {
  await download();
  await stage();
};

/** CloudNet's folder is as it was before any update: files, settings, database, worlds. */
function asBefore() {
  expect(versionThere()).toBe(OLD);
  for (const name of NAMES) expect(readFileSync(path.join(dir, name)), name).toEqual(jar(OLD, name));
  expect(JSON.parse(readFileSync(path.join(dir, "config.json"), "utf-8"))).toMatchObject({ maxMemory: 4096, ipAliases: { public: "0.0.0.0" } });
  expect(readFileSync(path.join(dir, "local", "database", "00.xd"), "utf-8")).toBe("the database");
  expect(readFileSync(path.join(dir, "local", "services", "Survival-1", "level.dat"), "utf-8")).toBe("a world");
  expect(installed).toBe(OLD);
}

beforeEach(() => startUnit.mockClear());

describe("the runner's download", () => {
  it("puts the four files under their names, the launcher out of its zip", async () => {
    await download();
    expect((await readdir(runnerDir)).sort()).toEqual(["CloudNet-Bridge.jar", "CloudNet-Rest.jar", "cloudnet.jar", "launcher.jar"]);
    expect(await readFile(path.join(runnerDir, "launcher.jar"))).toEqual(jar(NEW, "launcher.jar"));
  });

  it("refuses a file that is not the pinned one, and one it does not get", async () => {
    const url = NEW_RELEASE.files[1].url;
    const get = (said: Buffer | number) => fetchCloudnet({ release: NEW_RELEASE, dir: runnerDir, fetch: fetchOf({ [url]: said }) });
    await expect(get(Buffer.from("evil"))).rejects.toThrow(/SHA-256 differs/);
    await expect(get(500)).rejects.toThrow(/answered with 500/);
  });

  it("reads a zip within its bounds only", () => {
    const zip = zipOf("launcher.jar", Buffer.alloc(10_000, 65));
    expect(unzipOne(zip, "launcher.jar", 10_000)).toHaveLength(10_000);
    expect(() => unzipOne(zip, "launcher.jar", 9_999)).toThrow(/larger/);
    expect(() => unzipOne(zip, "other.jar", 10_000)).toThrow(/holds no/);
    expect(() => unzipOne(Buffer.from("no zip"), "launcher.jar", 10)).toThrow(/Not a zip/);
    expect(() => unzipOne(zip.subarray(40), "launcher.jar", 10_000)).toThrow();
  });
});

describe("what the root helper takes in", () => {
  it("copies the pinned files into root's folder, says which update it is, and starts the unit", async () => {
    await ready();
    expect(await readWork(helperDir)).toEqual({ id: ID, from: OLD, version: NEW, phase: "ready" });
    expect((await readdir(path.join(workFolder(helperDir), "files"))).sort()).toEqual([
      "CloudNet-Bridge.jar",
      "CloudNet-Rest.jar",
      "cloudnet.jar",
      "launcher.jar",
    ]);
    expect(startUnit).toHaveBeenCalledTimes(1);
    expect(versionThere()).toBe(OLD);
  });

  const refused = async (over: Partial<Parameters<typeof stageCloudnetUpdate>[0]>, message: RegExp) => {
    await expect(stage(over)).rejects.toMatchObject({ code: "UPDATE_REFUSED", message: expect.stringMatching(message) });
    expect(existsSync(workFolder(helperDir))).toBe(false);
    expect(startUnit).not.toHaveBeenCalled();
  };

  it("refuses a jar a runner that is not itself brings", async () => {
    await download();
    await writeFile(path.join(runnerDir, "cloudnet.jar"), "a jar of my own");
    await refused({}, /cloudnet\.jar is not the one this build pins/);
  });

  it("refuses a version this build does not list, the one installed, and an older one", async () => {
    await download();
    await refused({ version: "4.0.0-RC99" }, /does not know CloudNet 4\.0\.0-RC99/);
    installed = NEW;
    await refused({}, /not newer than the one installed/);
    await refused({ version: OLD }, /not newer than the one installed/);
    installed = "something else";
    await refused({}, /not newer/);
  });

  it.skipIf(!linux)("follows no link out of the runner's folder", async () => {
    await download();
    const file = path.join(runnerDir, "cloudnet.jar");
    await rm(file);
    await symlink(path.join(dir, "cloudnet.jar"), file);
    await refused({}, /is a link/);
    await rm(runnerDir, { recursive: true });
    await symlink(dir, runnerDir);
    await refused({}, /link or not a folder/);
  });

  it("takes one at a time; a stage cut short a while ago is taken over, an update at work never", async () => {
    await ready();
    await expect(stage({ id: "another0123456789" })).rejects.toMatchObject({
      code: "UPDATE_REFUSED",
      message: expect.stringMatching(/under way/),
    });
    // Its unit is asked to run, in case it did not come to its end.
    expect(startUnit).toHaveBeenCalledTimes(2);
    expect((await readWork(helperDir))?.id).toBe(ID);

    await rm(path.join(workFolder(helperDir), "work.json"));
    await expect(stage()).rejects.toMatchObject({ message: expect.stringMatching(/under way/) });
    const old = new Date(Date.now() - 600_000);
    await utimes(workFolder(helperDir), old, old);
    await stage();
    expect((await readWork(helperDir))?.phase).toBe("ready");
  });
});

describe("the update", () => {
  it("stops CloudNet, swaps its files, starts it, and stays once it answers as the new version", async () => {
    await ready();
    const m = machine();
    const end = await update(m);
    expect(end).toMatchObject({ id: ID, from: OLD, version: NEW, ok: true, started: [], missing: [] });
    expect(m.events.filter((e) => !e.startsWith("POST"))).toEqual(["stop", `start ${NEW}`]);
    for (const name of NAMES) expect(readFileSync(path.join(dir, name)), name).toEqual(jar(NEW, name));
    expect(installed).toBe(NEW);
    expect(await readLastCloudnetUpdate(helperDir)).toEqual(end);
    expect(existsSync(workFolder(helperDir))).toBe(false);
    expect(readFileSync(path.join(dir, "local", "services", "Survival-1", "level.dat"), "utf-8")).toBe("a world");
    // The files before are still there, by hand.
    expect(readFileSync(path.join(dir, KEPT_FOLDER, ID, "files", "cloudnet.jar"))).toEqual(jar(OLD, "cloudnet.jar"));
  });

  it("gives services time to save their worlds before it stops them", async () => {
    await ready();
    const m = machine();
    await update(m);
    const kept: unknown = JSON.parse(readFileSync(path.join(dir, KEPT_FOLDER, ID, "settings", "config.json"), "utf-8"));
    expect(kept).toEqual({ maxMemory: 4096, processTerminationTimeoutSeconds: 60, ipAliases: { public: "0.0.0.0" } });
    expect(m.events.indexOf("POST /api/v3/node/reload?type=config")).toBe(0);
    expect(m.events.indexOf("stop")).toBe(1);
  });

  it.each([
    ["is in a cluster, with another node that is away", { nodes: [{ local: true, state: "READY" }, { local: false, state: "UNAVAILABLE" }] }],
    ["does not say whether it is in one", {}],
  ])("never has it read its config anew where CloudNet %s: that gives all nodes this one's tasks", async (_what, cluster) => {
    await ready();
    const m = machine({ cluster });
    const log: string[] = [];
    expect(await update(m, { log: (line) => log.push(line) })).toMatchObject({ ok: true, version: NEW });
    expect(m.call.mock.calls.filter(([, at]) => at.includes("reload"))).toEqual([]);
    expect(m.events[0]).toBe("stop");
    // It counts from the next start on.
    expect(JSON.parse(readFileSync(path.join(dir, KEPT_FOLDER, ID, "settings", "config.json"), "utf-8"))).toMatchObject({ processTerminationTimeoutSeconds: 60 });
    expect(log.join("\n")).toMatch(/cluster/);
  });

  it.each([
    ["does not answer", (v: string) => (v === NEW ? null : v)],
    ["answers as another version", (v: string) => (v === NEW ? "4.0.0-RC15" : v)],
  ])("goes back when the new one %s: files, settings and database as they were", async (_what, answers) => {
    await ready();
    const m = machine({ answers });
    const end = await update(m);
    expect(end).toMatchObject({ ok: false, back: true, reason: expect.stringMatching(/did not answer within/) });
    expect(m.events.filter((e) => !e.startsWith("POST"))).toEqual(["stop", `start ${NEW}`, "stop", `start ${OLD}`]);
    asBefore();
    expect(existsSync(workFolder(helperDir))).toBe(false);
  });

  it("goes back when CloudNet cannot be stopped", async () => {
    await ready();
    const m = machine();
    m.system.stopCloudnet.mockRejectedValueOnce(new Error("it did not end"));
    expect(await update(m)).toMatchObject({ ok: false, back: true, reason: expect.stringMatching(/it did not end/) });
    asBefore();
  });

  it("says so when the one before is back but does not answer either", async () => {
    await ready();
    const end = await update(machine({ answers: () => null }));
    expect(end).toMatchObject({ ok: false, back: false, reason: expect.stringMatching(/back in place but does not answer/) });
    asBefore();
  });

  it("starts the static services again that ran on this node, each under its name, with its own settings", async () => {
    await ready();
    const m = machine({
      services: [
        service("Survival-1"),
        service("Survival-3"),
        service("Creative-2"),
        service("Lobby-1", { isStatic: false }),
        service("Survival-2", { state: "PREPARED" }),
        service("Other-1", { node: "Node-2" }),
      ],
      wanted: ["Survival-1"],
      refuses: ["Creative-2"],
    });
    const end = await update(m);
    expect(end).toMatchObject({ ok: true, started: ["Survival-1", "Survival-3"], missing: ["Creative-2"] });
    const made = m.call.mock.calls.filter(([, at]) => at.startsWith("/api/v3/service/create"));
    expect(made.map(([, , body]) => (body as { serviceId: { taskServiceId: number } }).serviceId.taskServiceId)).toEqual([3, 2]);
    expect(made[0][2]).toMatchObject({ processConfig: { jvmOptions: ["-Dmine=1"] } });
  });

  it("a configuration goes back to CloudNet with its retries only where it has some: its API refuses none of them", () => {
    const { configuration } = service("Survival-1");
    expect(asCloudnetTakesIt(configuration)).toEqual({ ...configuration, retryConfiguration: null });
    const some = { ...configuration, retryConfiguration: { maxRetries: 2, backoffStrategy: [5000], eventReceivers: {} } };
    expect(asCloudnetTakesIt(some)).toBe(some);
  });

  it("starts them again after it went back too", async () => {
    await ready();
    const end = await update(machine({ services: [service("Survival-1")], answers: (v) => (v === NEW ? null : v) }));
    expect(end).toMatchObject({ ok: false, back: true, started: ["Survival-1"], missing: [] });
  });

  it("says in one sentence that the new one did not start, so that the way to help oneself is not cut off", async () => {
    await ready();
    const m = machine();
    m.system.startCloudnet.mockImplementationOnce(async () => {
      throw new Error(`systemctl start cloudnet.service: ${"Job for cloudnet.service failed. ".repeat(20)}`);
    });
    m.system.files.swapBack = async () => {
      throw new Error("local/database: EIO");
    };
    const end = await update(m);
    expect(end?.reason).toMatch(new RegExp(`^CloudNet ${NEW} did not start \\(journalctl -u cloudnet\\)\\. .*local/database.*systemctl start aethera-cloudnet-update$`));
  });

  it("a stop of the machine while the new one is awaited goes back, without waiting any longer", async () => {
    await ready();
    const stop = new AbortController();
    const m = machine({ services: [service("Survival-1")], answers: (v) => (v === NEW ? null : v) });
    m.system.startCloudnet.mockImplementationOnce(async () => {
      setTimeout(() => stop.abort(), 20);
    });
    const end = await update(m, { signal: stop.signal, waitMs: 60_000 });
    expect(end).toMatchObject({ ok: false, back: true, reason: expect.stringMatching(/was stopped/), missing: ["Survival-1"] });
    asBefore();
  });

  it.each(["stopping", "swapping", "starting", "back"] as const)(
    "a machine that lost its power while %s goes back at the next boot",
    async (phase) => {
      await ready();
      const files = placedFiles(NEW_RELEASE);
      if (phase !== "stopping") await swapIn({ dir, id: ID, staged: path.join(workFolder(helperDir), "files"), files });
      if (phase === "starting" || phase === "back") await writeFile(path.join(dir, "local", "database", "00.xd"), "in the new form");
      await writeWork(helperDir, { id: ID, from: OLD, version: NEW, phase });
      const end = await update(machine());
      expect(end).toMatchObject({ ok: false, back: true, reason: "The update was cut short" });
      asBefore();
    },
  );

  it("one the new CloudNet had answered to is finished instead", async () => {
    await ready();
    await swapIn({ dir, id: ID, staged: path.join(workFolder(helperDir), "files"), files: placedFiles(NEW_RELEASE) });
    await writeWork(helperDir, { id: ID, from: OLD, version: NEW, phase: "good" });
    expect(await update(machine())).toMatchObject({ ok: true });
    expect(installed).toBe(NEW);
    expect(versionThere()).toBe(NEW);
  });

  it("finished at the next boot, it waits for CloudNet before it asks for the services", async () => {
    await ready();
    await swapIn({ dir, id: ID, staged: path.join(workFolder(helperDir), "files"), files: placedFiles(NEW_RELEASE) });
    await writeFile(path.join(workFolder(helperDir), "services.json"), JSON.stringify([{ name: "Survival-3", configuration: service("Survival-3").configuration }]), {
      mode: 0o600,
    });
    await writeWork(helperDir, { id: ID, from: OLD, version: NEW, phase: "good" });
    let asked = 0;
    const end = await update(machine({ answers: (v) => (asked++ < 3 ? null : v) }));
    expect(end).toMatchObject({ ok: true, started: ["Survival-3"], missing: [] });
  });

  it("says it when the services could not be read before: nobody is told that all of them run again", async () => {
    await ready();
    const end = await update(machine({ services: [service("Survival-1")], list: "broken" }));
    expect(end).toMatchObject({ ok: true, unread: true, started: [], missing: [] });
    expect(parseCloudnetUpdateResult(JSON.parse(JSON.stringify(end)))).toEqual(end);
    installed = OLD;
    for (const name of NAMES) await writeFile(path.join(dir, name), jar(OLD, name));
    await ready();
    expect(await update(machine())).not.toHaveProperty("unread");
  });

  it("does not stop CloudNet where its settings do not fit on the disk a second time", async () => {
    await ready();
    const m = machine({ free: 100 * 1024 * 1024 });
    expect(await update(m)).toMatchObject({ ok: false, back: true, reason: expect.stringMatching(/not enough free space/) });
    expect(m.events).toEqual([]);
    expect(existsSync(workFolder(helperDir))).toBe(false);
    asBefore();
  });

  it("keeps what it needs where the way back does not come to its end, starts no other update over it, and goes it again", async () => {
    await ready();
    const m = machine({ answers: (v) => (v === NEW ? null : v) });
    const { swapBack: back } = m.system.files;
    m.system.files.swapBack = ({ id }) =>
      swapBack({
        dir,
        id,
        rename: async (from, to) => {
          if (String(to).endsWith("database")) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
          return rename(from, to);
        },
      });
    const end = await update(m);
    expect(end).toMatchObject({ ok: false, back: false, reason: expect.stringMatching(/could not be put back.*local\/database.*systemctl start aethera-cloudnet-update/) });
    expect(await readWork(helperDir)).toMatchObject({ id: ID, phase: "back" });
    expect(await readFile(path.join(dir, KEPT_FOLDER, ID, "settings", "local", "database", "00.xd"), "utf-8")).toBe("the database");
    // All else is back already.
    expect(versionThere()).toBe(OLD);
    expect(JSON.parse(readFileSync(path.join(dir, "config.json"), "utf-8"))).toMatchObject({ maxMemory: 4096 });

    // Root's folder gone by hand: the next one sees what was left of this one, before CloudNet stops.
    await rm(workFolder(helperDir), { recursive: true });
    await stage({ id: "another0123456789" });
    const another = machine();
    expect(await update(another)).toMatchObject({ ok: false, back: true, reason: expect.stringMatching(new RegExp(`not taken back whole.*${ID}`)) });
    expect(another.events).toEqual([]);
    await expect(swapIn({ dir, id: "another0123456789", staged: runnerDir, files: placedFiles(NEW_RELEASE) })).rejects.toThrow(/not taken back whole/);

    // Its unit, again, as at the next start of the machine.
    await stage();
    await writeWork(helperDir, { id: ID, from: OLD, version: NEW, phase: "back" });
    m.system.files.swapBack = back;
    expect(await update(m)).toMatchObject({ ok: false, back: true });
    asBefore();
    expect(existsSync(workFolder(helperDir))).toBe(false);
    expect((await readdir(path.join(dir, "local"))).sort()).toEqual(["database", "services"]);
    await stage({ id: "another0123456789" });
    expect(await update(machine())).toMatchObject({ ok: true });
  });

  it("names what could not be put back as it has no copy", async () => {
    await ready();
    const m = machine({ answers: (v) => (v === NEW ? null : v) });
    const { swapBack: back } = m.system.files;
    m.system.files.swapBack = async (which) => [...(await back(which)), "local/plugin.aethera-old-x"];
    expect(await update(m)).toMatchObject({ ok: false, back: true, reason: expect.stringMatching(/in its folder under: local\/plugin\.aethera-old-x/) });
  });

  it("checks the version and the files once more before it touches CloudNet", async () => {
    await ready();
    await writeFile(path.join(workFolder(helperDir), "files", "cloudnet.jar"), "changed");
    const m = machine();
    expect(await update(m)).toMatchObject({ ok: false, back: true, reason: expect.stringMatching(/not the one this build pins/) });
    await ready();
    installed = NEW;
    expect(await update(m)).toMatchObject({ ok: false, reason: expect.stringMatching(/not newer/) });
    expect(m.events).toEqual([]);
  });

  it("does nothing without an update taken in", async () => {
    const m = machine();
    expect(await update(m)).toBeNull();
    expect(m.events).toEqual([]);
  });
});

describe("the files in CloudNet's folder", () => {
  const FILES: PlacedFile[] = placedFiles(NEW_RELEASE);
  const swap = () => swapIn({ dir, id: ID, staged: path.join(workFolder(helperDir), "files"), files: FILES });

  beforeEach(ready);

  it("a module the owner took out stays out, there and back", async () => {
    await rm(path.join(dir, "modules", "CloudNet-Bridge.jar"));
    await swap();
    expect(existsSync(path.join(dir, "modules", "CloudNet-Bridge.jar"))).toBe(false);
    await swapBack({ dir, id: ID });
    expect(existsSync(path.join(dir, "modules", "CloudNet-Bridge.jar"))).toBe(false);
    expect(versionThere()).toBe(OLD);
  });

  it("the way back is safe to go twice, and never takes another update's files", async () => {
    await swap();
    await swapBack({ dir, id: "another0123456789" });
    expect(versionThere()).toBe(NEW);
    await swapBack({ dir, id: ID });
    await swapBack({ dir, id: ID });
    asBefore();
    await expect(swapBack({ dir, id: "../../etc" })).rejects.toThrow(/Not an update's id/);
  });

  it("has its copies on the disk before it replaces the first file", async () => {
    const seen: unknown[] = [];
    const sync = async (kept: string) => {
      seen.push(path.relative(dir, kept), versionThere(), (await readdir(kept)).sort(), (await readdir(path.join(kept, "files"))).length);
      throw new Error("this disk cannot be asked for it");
    };
    await swapIn({ dir, id: ID, staged: path.join(workFolder(helperDir), "files"), files: FILES, sync });
    expect(seen).toEqual([path.join(KEPT_FOLDER, ID), OLD, ["files", "settings"], NAMES.length]);
    expect(versionThere()).toBe(NEW);
  });

  it("leaves nothing of a copy that did not come to its end: CloudNet needs the room", async () => {
    await rm(path.join(workFolder(helperDir), "files", "CloudNet-Bridge.jar"));
    await expect(swap()).rejects.toThrow(/ENOENT/);
    expect(await readdir(path.join(dir, KEPT_FOLDER))).toEqual([]);
    expect((await readdir(dir)).filter((name) => name.includes(".aethera-new"))).toEqual([]);
    // One that was killed in the middle of it.
    await mkdir(path.join(dir, KEPT_FOLDER, ID, "settings"), { recursive: true });
    await swapBack({ dir, id: ID });
    expect(await readdir(path.join(dir, KEPT_FOLDER))).toEqual([]);
    asBefore();
  });

  it("the way back reaches another disk, which the owner's folders may be on, and is safe to go twice there too", async () => {
    await swap();
    const kept = path.join(dir, KEPT_FOLDER);
    const across = async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
      if (String(from).startsWith(kept)) throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
      return rename(from, to);
    };
    for (let n = 0; n < 2; n++) expect(await swapBack({ dir, id: ID, rename: across })).toEqual([]);
    asBefore();
    expect((await readdir(path.join(dir, "local"))).sort()).toEqual(["database", "services"]);
    expect((await readdir(path.join(dir, "modules"))).filter((name) => name.includes("aethera"))).toEqual([]);
  });

  it.skipIf(!linux || !existsSync("/dev/shm"))("updates and goes back where modules and local are links to another disk", async () => {
    const disk = await mkdtemp("/dev/shm/aethera-own-update-");
    try {
      for (const name of ["modules", "local"]) {
        await cp(path.join(dir, name), path.join(disk, name), { recursive: true });
        await rm(path.join(dir, name), { recursive: true });
        await symlink(path.join(disk, name), path.join(dir, name));
      }
      await swap();
      expect(await readFile(path.join(disk, "modules", "CloudNet-Bridge.jar"), "utf-8")).toContain(`of ${NEW}`);
      await swapBack({ dir, id: ID });
      asBefore();
    } finally {
      await rm(disk, { recursive: true, force: true });
    }
  });

  /** What a plugin may make: a pipe, and folders closed to CloudNet's own user. */
  const awkward = async () => {
    const plugin = path.join(dir, "local", "plugin");
    await mkdir(path.join(plugin, "secret"), { recursive: true });
    await writeFile(path.join(plugin, "secret", "key"), "mine");
    await writeFile(path.join(plugin, "data"), "before");
    execFileSync("mkfifo", [path.join(plugin, "pipe"), path.join(dir, "local", "pipe")]);
    await chmod(path.join(plugin, "secret"), 0);
    await chmod(plugin, 0o500);
    await mkdir(path.join(dir, "modules", "Closed"));
    await writeFile(path.join(dir, "modules", "Closed", "config.json"), "{}");
    await chmod(path.join(dir, "modules", "Closed"), 0o500);
  };
  const open = async () => {
    for (const one of [["local", "plugin"], ["local", "plugin", "secret"], ["modules", "Closed"]]) await chmod(path.join(dir, ...one), 0o700).catch(() => {});
  };

  it.skipIf(!asUser)("names what it cannot copy before CloudNet stops, updates all the same, time and again, and loses none of it on the way back", async () => {
    await awkward();
    const files = { dir, staged: path.join(workFolder(helperDir), "files"), files: FILES };
    const left = { no: null, leftOut: ["local/pipe", "local/plugin/pipe", "local/plugin/secret"] };
    for (const id of [ID, "another0123456789", "athird0123456789"]) {
      for (const name of NAMES) await writeFile(path.join(dir, name), jar(OLD, name));
      const said = await makeReady({ ...files, id });
      expect({ ...said, leftOut: said.leftOut.sort() }).toEqual(left);
      await swapIn({ ...files, id });
    }
    expect(await readdir(path.join(dir, KEPT_FOLDER))).toEqual(["athird0123456789"]);

    // The new version's plugin leaves its folder closed too, with what it wrote.
    const plugin = path.join(dir, "local", "plugin");
    await chmod(plugin, 0o700);
    await writeFile(path.join(plugin, "data"), "in the new form");
    await chmod(plugin, 0o500);
    expect(await swapBack({ dir, id: "athird0123456789" })).toEqual([]);
    asBefore();
    expect(await readFile(path.join(plugin, "data"), "utf-8")).toBe("before");
    expect((await lstat(path.join(plugin, "pipe"))).isFIFO()).toBe(true);
    expect((await lstat(plugin)).mode & 0o777).toBe(0o500);
    expect((await lstat(path.join(plugin, "secret"))).mode & 0o777).toBe(0);
    await open();
    expect(await readFile(path.join(plugin, "secret", "key"), "utf-8")).toBe("mine");
    expect((await readdir(path.join(dir, "local"))).sort()).toEqual(["database", "pipe", "plugin", "services"]);
    expect((await readdir(path.join(dir, "modules"))).filter((name) => name.includes("aethera"))).toEqual([]);
  });

  it.skipIf(!asUser)("keeps and names what was moved aside where something in it can neither be copied nor moved", async () => {
    await awkward();
    await swap();
    const aside = `local/plugin.aethera-old-${ID}`;
    const stuck = async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
      if (String(from).endsWith("/secret")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return rename(from, to);
    };
    expect(await swapBack({ dir, id: ID, rename: stuck })).toEqual([aside]);
    asBefore();
    await chmod(path.join(dir, aside), 0o700);
    await chmod(path.join(dir, aside, "secret"), 0o700);
    expect(await readFile(path.join(dir, aside, "secret", "key"), "utf-8")).toBe("mine");
  });

  it.skipIf(!asUser)("does not take settings it cannot read for none", async () => {
    await chmod(path.join(dir, "local"), 0o300);
    const said = await makeReady({ dir, id: ID, staged: path.join(workFolder(helperDir), "files"), files: FILES });
    expect(said.no).toMatch(/EACCES.*\/local/);
    await expect(swap()).rejects.toThrow(/EACCES/);
    await chmod(path.join(dir, "local"), 0o755);
    asBefore();
  });

  it("leaves a stop time that is long enough, and a config it cannot read, as they are", async () => {
    const file = path.join(dir, "config.json");
    expect(await raiseStopTime(dir)).toBe(true);
    const raised = await readFile(file, "utf-8");
    expect(await raiseStopTime(dir)).toBe(false);
    expect(await readFile(file, "utf-8")).toBe(raised);
    await writeFile(file, "not json");
    await expect(raiseStopTime(dir)).rejects.toThrow();
    expect(await readFile(file, "utf-8")).toBe("not json");
  });
});

describe("the runner's side of the order", () => {
  const ORDER = { id: ID, version: NEW, digest: releaseDigest(NEW_RELEASE) };
  const updates = (o: { install?: () => Promise<void>; fetch?: typeof fetch; diskBusy?: () => boolean } = {}) =>
    new CloudnetUpdates({
      dir: runnerDir,
      helperDir,
      installed: async () => installed,
      install: o.install ?? (() => stage()),
      fetch: o.fetch ?? fetchOf(),
      diskBusy: o.diskBusy ?? (() => false),
      releases: RELEASES,
    });
  /** Its part is over, and its folder cleared: nothing of it works on after the test. */
  const over = async (u: CloudnetUpdates) => {
    await vi.waitFor(() => expect(u.downloading).toBe(false));
    await vi.waitFor(() => expect(existsSync(runnerDir)).toBe(false));
  };

  it("answers at once, downloads, hands the files to the helper, and says how far it is", async () => {
    let install: () => void = () => {};
    const held = new Promise<void>((resolve) => (install = resolve));
    const u = updates({ install: () => held.then(() => stage()) });
    expect(await u.start(ORDER)).toEqual({ state: "updating" });
    expect(await u.state()).toMatchObject({ installed: OLD, running: { id: ID, version: NEW, step: "download" }, last: null });
    await expect(u.start({ ...ORDER, id: "another0123456789" })).rejects.toMatchObject({ code: "UPDATE_REFUSED" });
    install();
    await vi.waitFor(async () => expect((await u.state()).running?.step).toBe("stop"));
    await vi.waitFor(() => expect(existsSync(runnerDir)).toBe(false));
    await expect(u.start({ ...ORDER, id: "another0123456789" })).rejects.toMatchObject({ code: "UPDATE_REFUSED" });
    await writeWork(helperDir, { id: ID, from: OLD, version: NEW, phase: "starting" });
    expect((await u.state()).running?.step).toBe("start");
    await update(machine());
    expect(await u.state()).toMatchObject({ running: null, last: { id: ID, ok: false } });
  });

  it("begins nothing while a backup is made or restored on the node, and says so with a code of its own", async () => {
    let busy = true;
    const fetcher = vi.fn(fetchOf());
    const u = updates({ diskBusy: () => busy, fetch: fetcher });
    await expect(u.start(ORDER)).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await u.state()).toMatchObject({ running: null, last: null });
    expect(await u.underWay()).toBe(false);
    busy = false;
    expect(await u.start(ORDER)).toEqual({ state: "updating" });
    await over(u);
  });

  it("asks once more right before root's part, which would stop the service under a backup", async () => {
    let busy = false;
    const install = vi.fn(() => stage());
    const plain = fetchOf();
    const u = updates({
      diskBusy: () => busy,
      install,
      fetch: (async (url: string, init?: RequestInit) => {
        busy = true;
        return plain(url, init);
      }) as typeof fetch,
    });
    await u.start(ORDER);
    await vi.waitFor(async () => expect((await u.state()).last).toMatchObject({ ok: false, back: true, reason: expect.stringMatching(/backup/) }));
    expect(install).not.toHaveBeenCalled();
    await over(u);
  });

  it("has the way back of the last one gone again, should it not be at its end, and begins none over it", async () => {
    await ready();
    await writeWork(helperDir, { id: ID, from: OLD, version: NEW, phase: "back" });
    startUnit.mockClear();
    const get = fetchOf();
    await expect(updates({ fetch: get }).start({ ...ORDER, id: "another0123456789" })).rejects.toMatchObject({
      code: "UPDATE_REFUSED",
      message: expect.stringMatching(/still being put back/),
    });
    expect(startUnit).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(await readWork(helperDir)).toMatchObject({ id: ID, phase: "back" });
  });

  it("is under way from its first moment until root's part ended", async () => {
    const u = updates();
    expect(await u.underWay()).toBe(false);
    await u.start(ORDER);
    expect(u.downloading).toBe(true);
    for (let i = 0; i < 20; i++) expect(await u.underWay()).toBe(true);
    await over(u);
    expect(await u.underWay()).toBe(true);
    await update(machine());
    expect(await u.underWay()).toBe(false);
  });

  it("is one, for two orders at the same moment", async () => {
    const u = updates();
    const both = await Promise.allSettled([u.start(ORDER), u.start({ ...ORDER, id: "another0123456789" })]);
    expect(both.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
    await over(u);
  });

  it("refuses a version it does not know, other files than its own, and what is not newer", async () => {
    const u = updates();
    for (const bad of [
      { ...ORDER, version: "4.0.0-RC99" },
      { ...ORDER, digest: "a".repeat(64) },
      { ...ORDER, version: OLD, digest: releaseDigest(RELEASES[0]) },
    ]) {
      await expect(u.start(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: "UPDATE_REFUSED" });
    }
    expect((await u.state()).running).toBeNull();
  });

  it.each([
    ["the download fails", { fetch: fetchOf({ [NEW_RELEASE.files[0].url]: 503 }) }, /answered with 503/],
    ["the helper refuses", { install: async () => Promise.reject(new Error("An update is under way")) }, /under way/],
  ])("says why when %s: CloudNet was not touched", async (_what, o, reason) => {
    const u = updates(o);
    await u.start(ORDER);
    await vi.waitFor(async () =>
      expect((await u.state()).last).toMatchObject({ id: ID, ok: false, back: true, reason: expect.stringMatching(reason) }),
    );
    await vi.waitFor(() => expect(existsSync(runnerDir)).toBe(false));
    expect((await u.state()).running).toBeNull();
  });

  it("root's word counts when the helper's answer was lost and it took the update all the same", async () => {
    const u = updates({
      install: async () => {
        await stage();
        throw new Error("no answer");
      },
    });
    await u.start(ORDER);
    await vi.waitFor(async () => expect((await u.state()).running?.step).toBe("stop"));
    await vi.waitFor(() => expect(existsSync(runnerDir)).toBe(false));
    await update(machine());
    expect((await u.state()).last).toMatchObject({ id: ID, ok: true });
  });
});

describe("the update by hand", () => {
  let backupsDir: string;
  let journal: BackupJournal;
  beforeEach(async () => {
    backupsDir = path.join(root, "backups");
    await mkdir(backupsDir);
    journal = new BackupJournal(backupsDir);
  });
  /** Its unit does the work at once. */
  const byHand = (over: Partial<Parameters<typeof updateByHand>[0]> = {}) =>
    updateByHand({
      version: NEW,
      anyway: false,
      backupsDir,
      helperDir,
      installed: async () => installed,
      fetch: fetchOf(),
      startUnit: async () => void (await update(machine())),
      log: () => {},
      releases: RELEASES,
      pollMs: 5,
      ...over,
    });
  const making = (j: { creates: string[] }) => void j.creates.push("Survival-1");
  const restoring = (j: { restores: Record<string, unknown> }) =>
    void (j.restores["Lobby-2"] = { backup: "a".repeat(24), made: null, run: false, back: false });

  it("puts the version in place", async () => {
    expect(await byHand()).toMatchObject({ ok: true, version: NEW });
    expect(versionThere()).toBe(NEW);
  });

  it("ends, and says so, where the way back does not come to its end", async () => {
    const startUnit = async () => {
      const m = machine({ answers: (v) => (v === NEW ? null : v) });
      m.system.files.swapBack = async () => Promise.reject(new Error("local/database (EIO)"));
      await update(m);
    };
    expect(await byHand({ startUnit })).toMatchObject({ ok: false, back: false, reason: expect.stringMatching(/local\/database \(EIO\)/) });
    expect(await readWork(helperDir)).toMatchObject({ phase: "back" });
  });

  it("is refused while a backup is made or restored there, and says what to do: nothing is downloaded, and CloudNet is as it was", async () => {
    for (const [note, says] of [
      [making, /a backup of Survival-1 is being made/],
      [restoring, /a backup of Survival-1 is being made, Lobby-2 is being restored/],
    ] as const) {
      await journal.change(note);
      const get = fetchOf();
      const no = byHand({ fetch: get });
      await expect(no).rejects.toMatchObject({ code: "BACKUP_BUSY", message: expect.stringMatching(says) });
      await expect(no).rejects.toThrow(/systemctl restart aethera-runner.*aethera-runner update-cloudnet 4\.0\.0-RC17 --anyway/);
      expect(get).not.toHaveBeenCalled();
    }
    expect(existsSync(workFolder(helperDir))).toBe(false);
    asBefore();
  });

  it("is refused also when one began while it downloaded", async () => {
    const files = fetchOf();
    const get = (async (url: string) => {
      if (url.endsWith("CloudNet-Bridge.jar")) await journal.change(making);
      return files(url);
    }) as unknown as typeof fetch;
    await expect(byHand({ fetch: get })).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    expect(existsSync(workFolder(helperDir))).toBe(false);
    asBefore();
  });

  it("goes on when root says so, and the note stays for the runner", async () => {
    await journal.change(restoring);
    expect(await byHand({ anyway: true })).toMatchObject({ ok: true });
    const after = new BackupJournal(backupsDir);
    await after.load();
    expect(Object.keys(after.now.restores)).toEqual(["Lobby-2"]);
  });

  it("does not take a note it cannot read for none, and works on a node that has no backups at all", async () => {
    const file = path.join(backupsDir, "under-way.json");
    await writeFile(file, "{broken");
    await expect(byHand()).rejects.toThrow(/under-way\.json cannot be read.*--anyway/);
    if (linux) {
      await rm(file);
      await symlink("/etc/hostname", file);
      await expect(byHand()).rejects.toThrow(/cannot be read/);
    }
    asBefore();
    await rm(backupsDir, { recursive: true });
    expect(await byHand()).toMatchObject({ ok: true });
  });
});

describe("root's calls to CloudNet's REST", () => {
  it("go to 127.0.0.1 with a token of their own, take fixed paths only, and fail on anything but a 2xx", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/auth")) return new Response(JSON.stringify({ accessToken: { token: "t.o.k" } }));
      return url.endsWith("/service") ? new Response("", { status: 503 }) : new Response('{"a":1}');
    }) as unknown as typeof fetch;
    const credentials = async () => ({ user: "aethera", password: "secret" });
    const rest = localRest({ baseUrl: "http://127.0.0.1:2812", credentials, fetch: fetcher });
    expect(await rest.call("GET", "/api/v3/node")).toEqual({ a: 1 });
    expect(calls.map((c) => c.url)).toEqual(["http://127.0.0.1:2812/api/v3/auth", "http://127.0.0.1:2812/api/v3/node"]);
    expect(calls[1].init).toMatchObject({ redirect: "manual", headers: { authorization: "Bearer t.o.k" } });
    await expect(rest.call("GET", "/api/v3/service")).rejects.toThrow(/503/);
    await expect(rest.call("GET", "/api/v3/../../x")).rejects.toThrow(/Not a path/);
    expect(() => localRest({ baseUrl: "http://10.0.0.1:2812", credentials })).toThrow(/127\.0\.0\.1/);
  });

  it("read CloudNet's version as the install names it", () => {
    expect(versionOf({ version: { major: 4, minor: 0, patch: 0, versionType: "RC17" } })).toBe("4.0.0-RC17");
    expect(versionOf({ version: { major: 4, minor: 1, patch: 2, versionType: "RELEASE" } })).toBe("4.1.2");
    for (const odd of [null, {}, { version: "4.0.0" }, { version: { major: "4", minor: 0, patch: 0 } }]) expect(versionOf(odd)).toBeNull();
  });
});
