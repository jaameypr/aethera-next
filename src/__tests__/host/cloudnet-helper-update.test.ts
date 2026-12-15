import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, writeFile, utimes } from "node:fs/promises";
import { manifestText, RELEASE_PUBLIC_KEY_PEM } from "@/host/protocol/release";
import {
  HELPER_RUNTIME_MAX_MS,
  HELPER_STOP_MAX_MS,
  HELPER_UPDATE_LOCK_STALE_MS,
  HELPER_UPDATE_RUNTIME_MAX_MS,
  helperRuntimeMaxMs,
  parseHelperAnswer,
  parseHelperRequest,
  UPDATE_BINARY_MAX_BYTES,
  UPDATE_FILES,
  type HelperAnswer,
} from "@/host/cloudnet/helper/request";
import { realSystem, PROGRAM_TIMEOUT_MS, type HelperSystem } from "@/host/cloudnet/helper/system";
import { HELPER_READ_TIMEOUT_MS, runHelper } from "@/host/cloudnet/helper/main";
import {
  LAST_UPDATE_FILE,
  OWN_EXE,
  readLastUpdate,
  RUNNER_BIN,
  runUpdate,
  UPDATE_LOCK_FILE,
  UPDATE_RESTART_DELAY_MS,
  UPDATE_WAIT_MS,
} from "@/host/cloudnet/helper/update";
import { linkProblem } from "@/host/cloudnet/helper/links";
import { helperOptions, limitHelper, SESSION_OK_FILE, UPDATE_DIR } from "@/host/cloudnet/main";
import { DEFAULT_STATE_DIR } from "@/host/runner/state";

// The root helper's `update`: it replaces the CloudNet runner's executable
// only with a build the release key signed that is newer than the one that
// runs, and goes back to the one before when the new one has no session with
// the panel in time. What it reads is the runner's own folder, so it takes
// nothing there on trust: no link, no other kind of file, no size, no name.

const exec = vi.hoisted(() => ({ calls: [] as { file: string; args: string[] }[] }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn((file: string, args: string[], _options: unknown, done: (...a: unknown[]) => void) => {
      exec.calls.push({ file, args });
      queueMicrotask(() => done(null, "", ""));
      return {};
    }),
  };
});

const linux = process.platform === "linux";
const keys = generateKeyPairSync("ed25519");
const PUBLIC_KEY = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const OLD = Buffer.from("the runner before\n");
const NEW = Buffer.from("the new runner\n".repeat(200_000)); // Over one read of the copy.
const ARM64 = Buffer.from("the new runner, arm64\n");
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

let dir: string;
let updateDir: string;
let binPath: string;
/** The executable the helper's process runs: the installed one, under a second name (/proc/self/exe on a node). */
let ownExe: string;
let marker: string;
let resultDir: string;

beforeEach(async () => {
  // As on a node: the runner's state folder holds update/ and session-ok.
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-cloudnet-update-"));
  updateDir = path.join(dir, "aethera-runner", "update");
  marker = path.join(dir, "aethera-runner", "session-ok");
  binPath = path.join(dir, "bin", "aethera-runner");
  ownExe = path.join(dir, "exe");
  resultDir = path.join(dir, "helper");
  await mkdir(updateDir, { recursive: true });
  await mkdir(path.dirname(binPath));
  await mkdir(resultDir);
  await writeFile(binPath, OLD, { mode: 0o755 });
  await link(binPath, ownExe);
  await writeFile(marker, "1.4.0");
  exec.calls.length = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

/** What the runner put into its update folder: a release of `version`, signed with `key`. */
async function release(
  o: { version?: string; key?: KeyObject; binary?: Buffer; pins?: { amd64: string; arm64: string }; signature?: Buffer; manifest?: string } = {},
) {
  const manifest = o.manifest ?? manifestText(o.version ?? "1.5.0", o.pins ?? { amd64: sha256(NEW), arm64: sha256(ARM64) });
  await writeFile(path.join(updateDir, UPDATE_FILES.manifest), manifest);
  await writeFile(path.join(updateDir, UPDATE_FILES.signature), o.signature ?? sign(null, Buffer.from(manifest), o.key ?? keys.privateKey));
  await writeFile(path.join(updateDir, UPDATE_FILES.binary), o.binary ?? NEW);
}

/** A system whose restart starts the runner at binPath: it gets a session and says so, or it does not. */
function machine(session: (installed: Buffer) => string | null = () => "1.5.0") {
  const events: string[] = [];
  const system: HelperSystem = {
    existingRule: async () => "none",
    ufwAllow: async () => {},
    ufwDelete: async () => {},
    restartCloudnet: async () => {},
    restartRunner: vi.fn(async () => {
      const installed = await readFile(binPath);
      const result = await readLastUpdate(path.join(resultDir, LAST_UPDATE_FILE)).catch(() => null);
      events.push(`restart ${installed.equals(OLD) ? "old" : "new"}${result ? ` result ${result.ok}` : ""}`);
      const said = session(installed);
      if (said !== null) await writeFile(marker, said);
    }),
  };
  return { system, events };
}

const options = (system: HelperSystem, over: Partial<Parameters<typeof runUpdate>[0]> = {}): Parameters<typeof runUpdate>[0] => ({
  version: "1.5.0",
  currentVersion: "1.4.0",
  updateDir,
  binPath,
  ownExe,
  publicKeyPem: PUBLIC_KEY,
  arch: "amd64",
  system,
  sessionMarker: marker,
  resultDir,
  waitMs: 400,
  restartDelayMs: 0,
  pollMs: 20,
  log: () => {},
  ...over,
});

const result = async () => JSON.parse(await readFile(path.join(resultDir, LAST_UPDATE_FILE), "utf-8")) as Record<string, unknown>;
const binFiles = async () => (await readdir(path.dirname(binPath))).sort();

/** Refused with UPDATE_REFUSED, and nothing on the machine changed: no file, no restart, no result, no lock. */
async function refused(over: Partial<Parameters<typeof runUpdate>[0]>, message: RegExp) {
  const { system, events } = machine();
  await expect(runUpdate(options(system, over))).rejects.toMatchObject({ code: "UPDATE_REFUSED", message: expect.stringMatching(message) });
  expect(events).toEqual([]);
  expect(await binFiles()).toEqual(["aethera-runner"]);
  expect(await readFile(binPath)).toEqual(OLD);
  expect(await readdir(resultDir)).toEqual([]);
}

describe("an update the helper carries out", () => {
  it("puts the new runner in place, keeps the one before, restarts once, and writes that it worked", async () => {
    await release();
    const { system, events } = machine();
    const update = await runUpdate(options(system));
    expect(update.answer).toEqual({ ok: true, state: "updating" });
    // The answer goes out before the runner that waits for it is restarted.
    expect(events).toEqual([]);
    expect(await readFile(binPath)).toEqual(NEW);
    expect(await readFile(`${binPath}.old`)).toEqual(OLD);
    await update.finish();
    expect(events).toEqual(["restart new"]);
    expect(await binFiles()).toEqual(["aethera-runner", "aethera-runner.old"]);
    expect(await result()).toEqual({ version: "1.5.0", ok: true, at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) });
    // The lock is let go.
    expect(await readdir(resultDir)).toEqual([LAST_UPDATE_FILE]);
    if (linux) {
      expect((await stat(binPath)).mode & 0o7777).toBe(0o755);
      expect((await stat(path.join(resultDir, LAST_UPDATE_FILE))).mode & 0o777).toBe(0o644);
    }
  });

  it("takes the executable of its own architecture", async () => {
    await release({ binary: ARM64 });
    const { system } = machine();
    await (await runUpdate(options(system, { arch: "arm64" }))).finish();
    expect(await readFile(binPath)).toEqual(ARM64);
    await rename(`${binPath}.old`, binPath);
    await rm(resultDir, { recursive: true });
    await mkdir(resultDir);
    await refused({ arch: "amd64" }, /SHA-256/);
  });

  it("replaces what an update before left: the older runner, and a copy that was cut short", async () => {
    await writeFile(`${binPath}.old`, "older still");
    await writeFile(`${binPath}.new`, "half a runner");
    await writeFile(path.join(resultDir, LAST_UPDATE_FILE), '{"version":"1.5.0","ok":false,"at":"2026-12-13T10:00:00.000Z","reason":"x"}');
    await release();
    const { system, events } = machine();
    const update = await runUpdate(options(system));
    // The result of an update before says nothing about this one.
    expect(await readLastUpdate(path.join(resultDir, LAST_UPDATE_FILE))).toBeNull();
    await update.finish();
    expect(events).toEqual(["restart new"]);
    expect(await readFile(`${binPath}.old`)).toEqual(OLD);
    expect(await binFiles()).toEqual(["aethera-runner", "aethera-runner.old"]);
  });

  it("a pre-release counts as semver has it", async () => {
    await release({ version: "1.5.0-test.10" });
    const { system } = machine(() => "1.5.0-test.10");
    await (await runUpdate(options(system, { version: "1.5.0-test.10", currentVersion: "1.5.0-test.9" }))).finish();
    expect(await result()).toMatchObject({ version: "1.5.0-test.10", ok: true });
  });
});

describe("an update the helper refuses, with nothing changed", () => {
  it.each([
    ["the version that runs", "1.5.0", "1.5.0"],
    ["a lower version", "1.5.0", "1.5.1"],
    ["a pre-release of the version that runs", "1.5.0-rc.1", "1.5.0"],
    ["a version semver cannot order", "1.5.0-a..b", "1.4.0"],
  ])("%s", async (_what, version, currentVersion) => {
    await release({ version });
    await refused({ version, currentVersion }, /not newer/);
  });

  it("a manifest of another version than the one asked for", async () => {
    await release({ version: "1.6.0" });
    await refused({}, /1\.6\.0/);
  });

  it("a manifest another key signed, or changed after it was signed, or without a whole signature", async () => {
    await release({ key: generateKeyPairSync("ed25519").privateKey });
    await refused({}, /not signed with the release key/);
    const signature = sign(null, Buffer.from(manifestText("1.5.0", { amd64: sha256(NEW), arm64: sha256(ARM64) })), keys.privateKey);
    await release({ pins: { amd64: sha256(OLD), arm64: sha256(ARM64) }, signature });
    await refused({}, /not signed with the release key/);
    await release({ signature: signature.subarray(0, 63) });
    await refused({}, /64 bytes/);
    await release({ signature: Buffer.concat([signature, Buffer.from([0])]) });
    await refused({}, /64 bytes/);
  });

  it("a signed text that is no manifest", async () => {
    await release({ manifest: "version 1.5.0\n" });
    await refused({}, /manifest/);
  });

  it("an executable that is not the one the manifest names, and one without any byte", async () => {
    await release({ binary: Buffer.concat([NEW, Buffer.from("x")]) });
    await refused({}, /SHA-256/);
    await release({ binary: Buffer.alloc(0) });
    await refused({}, /SHA-256/);
  });

  it("a manifest of more than 1 KiB and an executable of more than 256 MiB, before it reads them", async () => {
    expect(UPDATE_BINARY_MAX_BYTES).toBe(256 * 1024 * 1024);
    await release({ manifest: `${manifestText("1.5.0", { amd64: sha256(NEW), arm64: sha256(ARM64) })}${"#".repeat(1024)}` });
    await refused({}, /1024 bytes/);
    await release();
    const large = await open(path.join(updateDir, UPDATE_FILES.binary), "w");
    await large.truncate(UPDATE_BINARY_MAX_BYTES + 1);
    await large.close();
    await refused({}, /268435456 bytes/);
  });

  it.each(Object.values(UPDATE_FILES))("a %s that is missing", async (name) => {
    await release();
    await rm(path.join(updateDir, name));
    await refused({}, /cannot be read \(ENOENT\)/);
  });

  it.skipIf(!linux).each(Object.values(UPDATE_FILES))("a %s that is a link, though it leads to the right file", async (name) => {
    await release();
    await rename(path.join(updateDir, name), path.join(dir, "elsewhere"));
    await symlink(path.join(dir, "elsewhere"), path.join(updateDir, name));
    await refused({}, /is a link/);
  });

  it.skipIf(!linux)("an update folder that is a link: root follows none the runner can make", async () => {
    await release();
    await rename(updateDir, path.join(dir, "elsewhere"));
    await symlink(path.join(dir, "elsewhere"), updateDir);
    await refused({}, /is a link|not a folder/);
  });

  it.skipIf(!linux)("a file in a folder that becomes a link only after the folder was looked at", async () => {
    await release();
    const { system, events } = machine();
    const swap = async () => {
      await rename(updateDir, path.join(dir, "elsewhere"));
      await symlink(path.join(dir, "elsewhere"), updateDir);
    };
    await expect(runUpdate(options(system, { beforeRead: swap }))).rejects.toMatchObject({ code: "UPDATE_REFUSED", message: expect.stringMatching(/link/) });
    expect(events).toEqual([]);
    expect(await readFile(binPath)).toEqual(OLD);
  });

  it.skipIf(!linux).each(Object.values(UPDATE_FILES))("a %s that is a pipe: it does not wait for a writer", async (name) => {
    await release();
    await rm(path.join(updateDir, name));
    expect(spawnSync("mkfifo", [path.join(updateDir, name)]).status).toBe(0);
    await refused({}, /not a plain file/);
  }, 5000);

  it("a runner's place that is no plain file", async () => {
    await release();
    await rm(binPath);
    await mkdir(binPath);
    const { system, events } = machine();
    await expect(runUpdate(options(system))).rejects.toMatchObject({ code: "UPDATE_REFUSED" });
    expect(events).toEqual([]);
    expect(await binFiles()).toEqual(["aethera-runner"]);
  });

  it("a second one while the first is at work, until the first has ended", async () => {
    await release();
    const { system, events } = machine();
    const first = await runUpdate(options(system));
    await expect(runUpdate(options(system, { currentVersion: "1.4.9" }))).rejects.toMatchObject({
      code: "UPDATE_REFUSED",
      message: expect.stringMatching(/under way/),
    });
    expect(await readFile(`${binPath}.old`)).toEqual(OLD);
    await first.finish();
    expect(events).toEqual(["restart new"]);
    await expect(lstat(path.join(resultDir, UPDATE_LOCK_FILE))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("a helper that is not the installed runner's any more (opened before the runner was replaced)", () => {
  /** The runner was replaced by hand with 1.6.0 while this helper, 1.4.0, waited for its line. */
  const replaced = async () => {
    await writeFile(`${binPath}.x`, OLD, { mode: 0o755 });
    await rename(`${binPath}.x`, binPath);
  };

  it("does not measure a build by its own version: a signed 1.5.0 is refused, with nothing changed", async () => {
    await release();
    await replaced();
    await refused({}, /replaced/);
  });

  it("is refused also after an update another helper carried out", async () => {
    await release();
    const { system } = machine();
    await (await runUpdate(options(system))).finish();
    await release({ version: "1.5.1" });
    await expect(runUpdate(options(system, { version: "1.5.1" }))).rejects.toMatchObject({ code: "UPDATE_REFUSED", message: expect.stringMatching(/replaced/) });
    expect(await readFile(binPath)).toEqual(NEW);
    expect(await readFile(`${binPath}.old`)).toEqual(OLD);
    expect(await readdir(resultDir)).toEqual([LAST_UPDATE_FILE]);
  });

  it("is refused when its own executable cannot be told", async () => {
    await release();
    await refused({ ownExe: path.join(dir, "none") }, /replaced/);
  });

  it("goes on after a rollback, which brings back the very file it runs", async () => {
    await release();
    const back = machine(() => null);
    await (await runUpdate(options(back.system, { waitMs: 50 }))).finish();
    const { system } = machine();
    await (await runUpdate(options(system))).finish();
    expect(await readFile(binPath)).toEqual(NEW);
  });
});

describe("a new runner that does not come back", () => {
  it("is taken out again: the one before is back and restarted, and the failure is written first", async () => {
    await release();
    const { system, events } = machine((installed) => (installed.equals(OLD) ? "1.4.0" : null));
    const update = await runUpdate(options(system));
    const started = Date.now();
    await update.finish();
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    // The runner before says why when the panel asks it: the result is there when it starts.
    expect(events).toEqual(["restart new", "restart old result false"]);
    expect(await readFile(binPath)).toEqual(OLD);
    expect(await binFiles()).toEqual(["aethera-runner"]);
    expect(await result()).toEqual({
      version: "1.5.0",
      ok: false,
      at: expect.any(String),
      reason: expect.stringMatching(/no session with the panel/),
    });
    expect(await readdir(resultDir)).toEqual([LAST_UPDATE_FILE]);
  });

  it.each([
    ["the version before", "1.4.0"],
    ["a longer text that starts with the version", "1.5.0-x"],
    ["the version and more than a version is long", `1.5.0${" ".repeat(80)}`],
  ])("is not taken as back by a marker of %s", async (_what, said) => {
    await release();
    const { system, events } = machine(() => said);
    await (await runUpdate(options(system, { waitMs: 100 }))).finish();
    expect(events).toHaveLength(2);
    expect(await result()).toMatchObject({ ok: false });
  });

  it.skipIf(!linux)("is not taken as back by a marker that is a link or a pipe", async () => {
    for (const make of [
      async () => {
        await writeFile(path.join(dir, "said"), "1.5.0");
        await symlink(path.join(dir, "said"), marker);
      },
      async () => void expect(spawnSync("mkfifo", [marker]).status).toBe(0),
    ]) {
      await release();
      await rm(marker, { force: true });
      await make();
      const { system } = machine(() => null);
      await (await runUpdate(options(system, { waitMs: 100 }))).finish();
      expect(await result()).toMatchObject({ ok: false });
      expect(await readFile(binPath)).toEqual(OLD);
    }
  }, 5000);

  it("is taken out at once when systemd cannot start it, with why", async () => {
    await release();
    const { system, events } = machine();
    vi.mocked(system.restartRunner).mockImplementationOnce(async () => {
      events.push("restart failed");
      throw new Error("/usr/bin/systemctl restart aethera-runner.service: it exited with 1: Unit is masked");
    });
    const started = Date.now();
    await (await runUpdate(options(system, { waitMs: 60_000 }))).finish();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(events).toEqual(["restart failed", "restart old result false"]);
    expect(await result()).toMatchObject({ ok: false, reason: expect.stringMatching(/Unit is masked/) });
  });

  it("is reported also when the one before cannot be put back", async () => {
    await release();
    const { system, events } = machine(() => null);
    const update = await runUpdate(options(system, { waitMs: 50 }));
    await rm(`${binPath}.old`);
    await update.finish();
    expect(events).toHaveLength(2);
    expect(await result()).toMatchObject({ ok: false, reason: expect.stringMatching(/could not be put back/) });
    expect(await readdir(resultDir)).toEqual([LAST_UPDATE_FILE]);
  });
});

describe("a helper that is stopped while its update is at work (SIGTERM, as on a reboot)", () => {
  const CUT_SHORT = /cut short/;
  /** The old runner is back and started, and the failure is written before. */
  async function wentBack(events: string[], expected: string[]) {
    expect(events).toEqual(expected);
    expect(await readFile(binPath)).toEqual(OLD);
    expect(await binFiles()).toEqual(["aethera-runner"]);
    expect(await result()).toMatchObject({ version: "1.5.0", ok: false, reason: expect.stringMatching(CUT_SHORT) });
    expect(await readdir(resultDir)).toEqual([LAST_UPDATE_FILE]);
  }

  it("goes back at once from a new runner that had no session yet", async () => {
    await release();
    const stop = new AbortController();
    const { system, events } = machine(() => null);
    const update = await runUpdate(options(system, { waitMs: 60_000, pollMs: 30_000, signal: stop.signal }));
    const done = update.finish();
    await vi.waitFor(() => expect(events).toEqual(["restart new"]), 10_000);
    const stopped = Date.now();
    stop.abort();
    await done;
    expect(Date.now() - stopped).toBeLessThan(20_000);
    await wentBack(events, ["restart new", "restart old result false"]);
  });

  it("goes back without ever starting the new runner, when it is stopped before that", async () => {
    await release();
    const stop = new AbortController();
    const { system, events } = machine();
    const update = await runUpdate(options(system, { restartDelayMs: 60_000, signal: stop.signal }));
    const done = update.finish();
    stop.abort();
    await done;
    await wentBack(events, ["restart old result false"]);
  });

  it("says so also when the stop ended the systemctl it waited for", async () => {
    await release();
    const stop = new AbortController();
    const { system, events } = machine();
    vi.mocked(system.restartRunner).mockImplementationOnce(async () => {
      stop.abort();
      throw new Error("/usr/bin/systemctl restart aethera-runner.service: it was ended by SIGTERM");
    });
    await (await runUpdate(options(system, { signal: stop.signal }))).finish();
    await wentBack(events, ["restart old result false"]);
  });

  it("keeps a new runner that had its session", async () => {
    await release();
    const stop = new AbortController();
    const { system, events } = machine();
    vi.mocked(system.restartRunner).mockImplementationOnce(async () => {
      await writeFile(marker, "1.5.0");
      stop.abort();
    });
    await (await runUpdate(options(system, { signal: stop.signal }))).finish();
    expect(events).toEqual([]);
    expect(await readFile(binPath)).toEqual(NEW);
    expect(await result()).toMatchObject({ ok: true });
  });

  it("replaces nothing when it is stopped before that", async () => {
    await release();
    const { system, events } = machine();
    const signal = AbortSignal.abort();
    await expect(runUpdate(options(system, { signal }))).rejects.toThrow(CUT_SHORT);
    expect(events).toEqual([]);
    expect(await binFiles()).toEqual(["aethera-runner"]);
    expect(await readFile(binPath)).toEqual(OLD);
    expect(await readdir(resultDir)).toEqual([]);
  });

  it("is told by the program's SIGTERM, for an update alone: any other helper ends at once, as before", () => {
    const listeners = () => process.listeners("SIGTERM");
    const before = listeners().length;
    const ports = limitHelper(vi.fn());
    ports.request({ verb: "ports" });
    expect(listeners()).toHaveLength(before);
    const update = limitHelper(vi.fn());
    update.request({ verb: "update", version: "1.5.0" });
    expect(listeners()).toHaveLength(before + 1);
    expect(update.signal.aborted).toBe(false);
    listeners().at(-1)!("SIGTERM");
    // A second one does not end it either: it is going back.
    expect(listeners()).toHaveLength(before + 1);
    expect(update.signal.aborted).toBe(true);
    update.end();
    ports.end();
    expect(listeners()).toHaveLength(before);
    expect(ports.signal.aborted).toBe(false);
  });

  it("is back before systemd kills it: its stop allows both restarts", () => {
    expect(2 * PROGRAM_TIMEOUT_MS + 20_000).toBeLessThanOrEqual(HELPER_STOP_MAX_MS);
  });
});

describe("an update whose helper was killed (a power cut)", () => {
  // Its lock is there, its pid is not; the new runner is in place and nobody saw whether it works.
  const killed = async () => {
    await writeFile(path.join(resultDir, UPDATE_LOCK_FILE), "4194305\n");
    await writeFile(`${binPath}.old`, "the runner before that");
  };
  const logged = async () => {
    const logs: string[] = [];
    await release();
    await (await runUpdate(options(machine().system, { log: (line) => logs.push(line) }))).finish();
    expect(await result()).toMatchObject({ ok: true });
    return logs.filter((line) => /cut short/.test(line));
  };

  it("is said by the next one, with where the runner before is, and does not stop it", async () => {
    await killed();
    expect(await logged()).toEqual([expect.stringContaining(`${binPath}.old`)]);
  });

  it("is not one that goes back at the end of its time: its lock holds until that is over", async () => {
    const lock = path.join(resultDir, UPDATE_LOCK_FILE);
    await release();
    await writeFile(lock, `${process.pid}\n`);
    const old = (ms: number) => utimes(lock, new Date(Date.now() - ms), new Date(Date.now() - ms));
    await old(HELPER_UPDATE_RUNTIME_MAX_MS + HELPER_STOP_MAX_MS - 10_000);
    await expect(runUpdate(options(machine().system))).rejects.toMatchObject({ code: "UPDATE_REFUSED", message: expect.stringContaining("under way") });
    await old(HELPER_UPDATE_RUNTIME_MAX_MS + HELPER_STOP_MAX_MS + 10_000);
    await (await runUpdate(options(machine().system))).finish();
    expect(await result()).toMatchObject({ ok: true });
  });

  it("is not said of one that had ended, nor without a lock left behind", async () => {
    await writeFile(`${binPath}.old`, "the runner before that");
    expect(await logged()).toEqual([]);
    await rename(`${binPath}.old`, binPath);
    await killed();
    await writeFile(path.join(resultDir, LAST_UPDATE_FILE), '{"version":"1.5.0","ok":true,"at":"2026-12-13T10:00:00.000Z"}');
    expect(await logged()).toEqual([]);
  });
});

describe("the last update's result", () => {
  const file = () => path.join(resultDir, LAST_UPDATE_FILE);

  it("is read exactly as it is written, and is none when there is none", async () => {
    expect(await readLastUpdate(file())).toBeNull();
    await writeFile(file(), '{"version":"1.5.0","ok":false,"at":"2026-12-13T10:00:00.000Z","reason":"It did not start"}');
    expect(await readLastUpdate(file())).toEqual({ version: "1.5.0", ok: false, at: "2026-12-13T10:00:00.000Z", reason: "It did not start" });
    for (const bad of ["{", "[]", '{"version":"x","ok":true,"at":"2026-12-13T10:00:00.000Z"}', '{"version":"1.5.0","ok":false,"at":"2026-12-13T10:00:00.000Z"}', '{"version":"1.5.0","ok":true,"at":"2026-12-13T10:00:00.000Z","x":1}']) {
      await writeFile(file(), bad);
      await expect(readLastUpdate(file()), bad).rejects.toThrow();
    }
  });
});

describe("the helper's update request", () => {
  it("is its verb and a version, and nothing else", () => {
    expect(parseHelperRequest('{"verb":"update","version":"1.5.0-test.2"}')).toEqual({ verb: "update", version: "1.5.0-test.2" });
    for (const bad of [
      '{"verb":"update"}',
      '{"verb":"update","version":"../1.5.0"}',
      '{"verb":"update","version":5}',
      '{"verb":"update","version":"1.5.0","path":"/tmp/x"}',
      '{"verb":"restart","version":"1.5.0"}',
      '{"verb":"openPort","port":25570,"proto":"tcp","version":"1.5.0"}',
    ]) {
      expect(() => parseHelperRequest(bad), bad).toThrow();
    }
    expect(parseHelperAnswer('{"ok":true,"state":"updating"}')).toEqual({ ok: true, state: "updating" });
    expect(() => parseHelperAnswer('{"ok":true,"state":"updated"}')).toThrow();
  });

  it("is answered, and the connection ended, before the runner is restarted", async () => {
    const order: string[] = [];
    const input = new PassThrough();
    const output = new PassThrough();
    let text = "";
    output.on("data", (chunk: Buffer) => (text += chunk.toString("utf-8")));
    output.on("end", () => order.push("answered"));
    const logs: string[] = [];
    const done = runHelper({
      input,
      output,
      admit: async () => null,
      config: async () => {
        throw new Error("not asked for");
      },
      book: path.join(resultDir, "ports.json"),
      system: machine().system,
      update: async (version) => ({
        answer: { ok: true, state: "updating" } as HelperAnswer & { ok: true },
        finish: async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          order.push(`finished ${version}`);
        },
      }),
      log: (line) => logs.push(line),
    });
    input.write('{"verb":"update","version":"1.5.0"}\n');
    await done;
    expect(text).toBe('{"ok":true,"state":"updating"}\n');
    expect(order).toEqual(["answered", "finished 1.5.0"]);
    expect(logs).toEqual(["update 1.5.0: done"]);
  });

  it("goes on when the runner hung up before its answer", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const finish = vi.fn(async () => {});
    const done = runHelper({
      input,
      output,
      admit: async () => null,
      config: async () => {
        throw new Error("not asked for");
      },
      book: path.join(resultDir, "ports.json"),
      system: machine().system,
      update: async () => {
        output.destroy(new Error("EPIPE"));
        return { answer: { ok: true, state: "updating" }, finish };
      },
      log: () => {},
    });
    input.write('{"verb":"update","version":"1.5.0"}\n');
    await done;
    expect(finish).toHaveBeenCalledTimes(1);
  });
});

describe("how long a helper runs", () => {
  it("is 300 s for an update, 90 s for the rest, and an update's parts fit in it", () => {
    expect(HELPER_UPDATE_RUNTIME_MAX_MS).toBe(300_000);
    expect(HELPER_RUNTIME_MAX_MS).toBe(90_000);
    expect(helperRuntimeMaxMs({ verb: "update", version: "1.5.0" })).toBe(300_000);
    for (const r of [{ verb: "restart" }, { verb: "ports" }, { verb: "openPort", port: 25570, proto: "tcp" }] as const) {
      expect(helperRuntimeMaxMs(r), r.verb).toBe(90_000);
    }
    // Stopped at the end of its time, it still holds the lock while it goes back.
    expect(HELPER_UPDATE_LOCK_STALE_MS).toBe(HELPER_UPDATE_RUNTIME_MAX_MS + HELPER_STOP_MAX_MS);
    expect(UPDATE_WAIT_MS).toBe(120_000);
    // The read, the restart, the wait and the rollback's restart: a minute and more is left for the copy.
    expect(HELPER_READ_TIMEOUT_MS + UPDATE_RESTART_DELAY_MS + UPDATE_WAIT_MS + 2 * PROGRAM_TIMEOUT_MS + 60_000).toBeLessThanOrEqual(HELPER_UPDATE_RUNTIME_MAX_MS);
  });

  it("is kept by the helper itself for every verb but update, since its unit allows 300 s", () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const port = limitHelper(exit);
    port.request({ verb: "ports" });
    vi.advanceTimersByTime(HELPER_RUNTIME_MAX_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockClear();
    const update = limitHelper(exit);
    update.request({ verb: "update", version: "1.5.0" });
    vi.advanceTimersByTime(HELPER_UPDATE_RUNTIME_MAX_MS);
    expect(exit).not.toHaveBeenCalled();
    const ended = limitHelper(exit);
    ended.end();
    vi.advanceTimersByTime(HELPER_RUNTIME_MAX_MS);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("the machine's links, on the panel's own machine (#64)", () => {
  const V4 = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n";
  const v4 = (link: string, destination = "00000000", mask = "00000000") =>
    `${link}\t${destination}\t0100000A\t0003\t0\t0\t0\t${mask}\t0\t0\t0\n`;
  const v6 = (link: string, destination = "0".repeat(32), length = "00") =>
    `${destination} ${length} ${"0".repeat(32)} 00 fe80${"0".repeat(27)}1 00000400 00000001 00000000 00000003 ${link.padStart(8)}\n`;
  const DOCKERS = ["lo", "eth0", "docker0", "br-0123456789ab", "br-aethera-rt", "veth1a2b3c4"];
  const NEVER = v6("lo", undefined, "00");

  async function links(o: { links?: string[]; v4?: string; v6?: string | null; bridges?: string } = {}) {
    const at = { proc: path.join(dir, "proc"), sys: path.join(dir, "net"), bridges: path.join(dir, "bridges.nft") };
    for (const folder of [at.proc, at.sys]) {
      await rm(folder, { recursive: true, force: true });
      await mkdir(folder);
    }
    for (const link of o.links ?? DOCKERS) await writeFile(path.join(at.sys, link), "");
    await writeFile(path.join(at.proc, "route"), V4 + (o.v4 ?? v4("eth0") + v4("docker0", "000011AC", "0000FFFF")));
    if (o.v6 !== null) await writeFile(path.join(at.proc, "ipv6_route"), o.v6 ?? v6("eth0") + v6("br-0123456789ab", `fe80${"0".repeat(28)}`, "40") + NEVER);
    await writeFile(
      at.bridges,
      o.bridges ?? '# Aethera\ndefine router_bridges = { "br-aethera-rt" }\ndefine docker_bridges = { "br-0123456789ab", "docker0" }\n',
    );
    return linkProblem(at);
  }

  it("are right with Docker's bridges, the router's, and a route out of the machine's own", async () => {
    expect(await links()).toBeNull();
    expect(await links({ v6: null })).toBeNull();
    expect(await links({ links: [...DOCKERS, "br0"], v4: v4("br0") })).toBeNull();
    // A network made since the install: named as Docker names one.
    expect(await links({ links: [...DOCKERS, "br-fedcba987654"] })).toBeNull();
    expect(await links({ links: [...DOCKERS, "br-own"], bridges: 'define docker_bridges = { "br-own", "br-aethera-rt" }\n' })).toBeNull();
  });

  it("are wrong with a br-* bridge that is none of Docker's, or a default route through one", async () => {
    expect(await links({ links: [...DOCKERS, "br-lan"] })).toMatch(/^br-lan is named like a bridge of Docker's.*such as br0/);
    expect(await links({ v4: v4("eth0") + v4("br-0123456789ab") })).toMatch(/default route leaves through br-0123456789ab.*such as br0/);
    expect(await links({ v4: v4("docker0") })).toMatch(/^This machine's default route leaves through docker0/);
    expect(await links({ v6: v6("eth0") + v6("br-lan") })).toMatch(/^This machine's IPv6 default route leaves through br-lan/);
  });

  it("stop an update before anything is touched", async () => {
    await release();
    await refused({ machine: async () => "br-lan is named like a bridge of Docker's" }, /^br-lan is named like/);
    const { system, events } = machine();
    await (await runUpdate(options(system, { machine: async () => null }))).finish();
    expect(events).toEqual(["restart new"]);
  });

  it("are asked about by the program's own helper, on the panel's machine alone", async () => {
    let local: object | undefined = { servicePorts: [44955, 45954] };
    vi.resetModules();
    vi.doMock("@/host/cloudnet/config", async (original) => ({ ...(await original<object>()), loadCloudnetConfig: async () => ({ local }) }));
    vi.doMock("@/host/cloudnet/helper/links", () => ({ linkProblem: async () => "br-lan" }));
    vi.doMock("@/host/cloudnet/helper/update", async (original) => ({
      ...(await original<object>()),
      runUpdate: async (o: Parameters<typeof runUpdate>[0]) => ({ answer: { ok: true, state: String(await o.machine!()) }, finish: async () => {} }),
    }));
    vi.doMock("@/host/cloudnet/helper/cloudnet-work", async (original) => ({ ...(await original<object>()), stageCloudnetUpdate: async () => "staged" }));
    try {
      const { helperOptions: fresh } = await import("@/host/cloudnet/main");
      const { update, updateCloudnet } = fresh("1-2-3", { input: new PassThrough(), output: new PassThrough(), signal: new AbortController().signal });
      const order = {} as Parameters<NonNullable<typeof updateCloudnet>>[0];
      expect((await update!("99.0.0")).answer.state).toBe("br-lan");
      // CloudNet's own update ends with a start of CloudNet, which these rules go with.
      await expect(updateCloudnet!(order)).rejects.toThrow("br-lan");
      local = undefined;
      expect((await update!("99.0.0")).answer.state).toBe("null");
      expect(await updateCloudnet!(order)).toBe("staged");
    } finally {
      for (const name of ["config", "helper/links", "helper/update", "helper/cloudnet-work"]) vi.doUnmock(`@/host/cloudnet/${name}`);
      vi.resetModules();
    }
  });
});

describe("the helper as the program starts it", () => {
  it("restarts the runner's own unit, by absolute path, waiting for it", async () => {
    await realSystem().restartRunner();
    expect(exec.calls).toEqual([{ file: "/usr/bin/systemctl", args: ["restart", "aethera-runner.service"] }]);
  });

  it("updates the installed runner from the runner's folder, with the key compiled into it, whatever the environment says", async () => {
    expect(RUNNER_BIN).toBe("/usr/local/bin/aethera-runner");
    expect(UPDATE_DIR).toBe(path.join(DEFAULT_STATE_DIR, "update"));
    expect(SESSION_OK_FILE).toBe("session-ok");
    expect(OWN_EXE).toBe("/proc/self/exe");
    const before = process.env.AETHERA_RUNNER_STATE;
    process.env.AETHERA_RUNNER_STATE = dir;
    try {
      // Signed, but with a key that is not the release's: were the test's
      // folder taken, the refusal would name the signature, not a missing file.
      await release();
      const { update } = helperOptions("1-2-3", { input: new PassThrough(), output: new PassThrough(), signal: new AbortController().signal });
      await expect(update!("99.0.0")).rejects.toThrow();
      expect(exec.calls).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.AETHERA_RUNNER_STATE;
      else process.env.AETHERA_RUNNER_STATE = before;
    }
    await refused({ publicKeyPem: RELEASE_PUBLIC_KEY_PEM }, /not signed with the release key/);
  });
});
