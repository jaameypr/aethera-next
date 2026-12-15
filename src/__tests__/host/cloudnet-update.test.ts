import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { ORDER_RESULTS, orderTimeoutMs, ordersFor, parseVersion } from "@/host/protocol/messages";
import { cloudnetAsset, MANIFEST_NAME, manifestText, parseReleasePin, RELEASE_BASE, SIGNATURE_NAME } from "@/host/protocol/release";
import type { CloudnetConfig } from "@/host/cloudnet/config";
import { CloudnetUpdates } from "@/host/cloudnet/cloudnet-update";
import { createCloudnetHandlers } from "@/host/cloudnet/handlers";
import { writeWork } from "@/host/cloudnet/helper/cloudnet-work";
import type { HostError } from "@/host/errors";
import { releaseDigest, type CloudnetRelease, type CloudnetUpdateState } from "@/host/protocol/cloudnet-releases";
import {
  askHelper,
  HELPER_ASK_MAX_MS,
  HELPER_UPDATE_ASK_MAX_MS,
  HELPER_UPDATE_SEND_MIN_MS,
  type HelperCall,
} from "@/host/cloudnet/helper-client";
import {
  HELPER_RUNTIME_MAX_MS,
  HELPER_UPDATE_RUNTIME_MAX_MS,
  UPDATE_FILES,
  type HelperAnswer,
  type HelperRequest,
} from "@/host/cloudnet/helper/request";
import type { LastUpdate } from "@/host/cloudnet/helper/update";
import { clearUpdate, DOWNLOAD_MAX_MS, fetchUpdate, releaseBase } from "@/host/cloudnet/update";
import { noDisk } from "./cloudnet-files-stand";
import { answerError } from "@/host/runner/answer-error";
import { StateStore, type RunnerState } from "@/host/runner/state";
import { RUNNER_VERSION } from "@/host/runner/version";

// The order `cloudnet.update`: the runner downloads the build the panel
// pins from its release into its own folder, checks it (the release key's
// signature, the panel's SHA-256s, the executable's own), and only then asks
// the root helper, which checks it all again, to replace it.

const linux = process.platform === "linux";
const keys = generateKeyPairSync("ed25519");
const PUBLIC_KEY = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const BINARY = Buffer.from("the new runner\n".repeat(50_000));
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const PIN = { version: "1.5.0", sha256: { amd64: sha256(BINARY), arm64: "a".repeat(64) } };
const BASE = "https://releases.test/download";

let dir: string;
let updateDir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-cloudnet-fetch-"));
  updateDir = path.join(dir, "update");
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

/** A release of `pin` at BASE, and what was asked of it. */
function release(o: { pin?: typeof PIN; key?: typeof keys.privateKey; files?: Record<string, () => Response> } = {}) {
  const manifest = manifestText((o.pin ?? PIN).version, (o.pin ?? PIN).sha256);
  const files: Record<string, () => Response> = {
    [MANIFEST_NAME]: () => new Response(manifest),
    [SIGNATURE_NAME]: () => new Response(new Uint8Array(sign(null, Buffer.from(manifest), o.key ?? keys.privateKey))),
    [cloudnetAsset("amd64")]: () => new Response(new Uint8Array(BINARY)),
    ...o.files,
  };
  const asked: string[] = [];
  const get = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    asked.push(String(url));
    expect(init?.headers ?? {}).toEqual({});
    const at = `${BASE}/v1.5.0/`;
    return String(url).startsWith(at) ? (files[String(url).slice(at.length)]?.() ?? new Response(null, { status: 404 })) : new Response(null, { status: 404 });
  });
  return { fetch: get as unknown as typeof fetch, asked };
}

function update(o: Partial<Parameters<typeof fetchUpdate>[0]> = {}) {
  return fetchUpdate({
    pin: PIN,
    ownVersion: "1.4.0",
    updateDir,
    base: BASE,
    publicKeyPem: PUBLIC_KEY,
    arch: "amd64",
    fetch: release().fetch,
    install: async () => {},
    ...o,
  });
}

describe("the build an update downloads", () => {
  it("is the panel's, from its release, whole in the runner's folder when the helper is asked, and gone after", async () => {
    const { fetch, asked } = release();
    const install = vi.fn(async () => {
      expect(await readFile(path.join(updateDir, UPDATE_FILES.binary))).toEqual(BINARY);
      expect((await readFile(path.join(updateDir, UPDATE_FILES.manifest), "utf-8"))).toBe(manifestText(PIN.version, PIN.sha256));
      expect((await readFile(path.join(updateDir, UPDATE_FILES.signature)))).toHaveLength(64);
      expect((await readdir(updateDir)).sort()).toEqual(Object.values(UPDATE_FILES).sort());
      if (process.platform !== "win32") {
        expect((await stat(updateDir)).mode & 0o777).toBe(0o700);
        expect((await stat(path.join(updateDir, UPDATE_FILES.binary))).mode & 0o777).toBe(0o600);
      }
    });
    await update({ fetch, install });
    expect(install).toHaveBeenCalledTimes(1);
    expect(asked).toEqual([MANIFEST_NAME, SIGNATURE_NAME, cloudnetAsset("amd64")].map((name) => `${BASE}/v1.5.0/${name}`));
    expect(await readdir(dir)).toEqual([]);
  });

  it("takes nothing an update before left in the folder", async () => {
    await mkdir(updateDir);
    await writeFile(path.join(updateDir, UPDATE_FILES.binary), "half a runner");
    await writeFile(path.join(updateDir, "x"), "x");
    await update({ install: async () => expect(await readdir(updateDir)).toHaveLength(3) });
  });

  /** Refused before the helper is asked, and nothing left. */
  async function refused(o: Partial<Parameters<typeof fetchUpdate>[0]>, message: RegExp, code: string | null = "UPDATE_REFUSED") {
    const install = vi.fn(async () => {});
    const err = (await update({ ...o, install }).then(
      () => null,
      (e: unknown) => e,
    )) as (Error & { code?: string }) | null;
    expect(err?.message).toMatch(message);
    expect(err?.code ?? null).toBe(code);
    expect(install).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  }

  it("is refused when the order's SHA-256s are not the manifest's, for either architecture, before the executable is fetched", async () => {
    for (const sha of [{ ...PIN.sha256, amd64: "b".repeat(64) }, { ...PIN.sha256, arm64: "b".repeat(64) }]) {
      const { fetch, asked } = release();
      await refused({ fetch, pin: { ...PIN, sha256: sha } }, /SHA-256/);
      expect(asked).toHaveLength(2);
    }
  });

  it("is refused when its manifest is another version's, or another key signed it", async () => {
    await refused({ fetch: release({ pin: { ...PIN, version: "1.6.0" } }).fetch }, /1\.6\.0/);
    await refused({ fetch: release({ key: generateKeyPairSync("ed25519").privateKey }).fetch }, /not signed with the release key/);
  });

  it("is refused when the executable is not the one the manifest names", async () => {
    const { fetch } = release({ files: { [cloudnetAsset("amd64")]: () => new Response("another runner") } });
    await refused({ fetch }, /SHA-256/);
  });

  it.each(["1.5.0", "1.5.1", "2.0.0"])("is refused when the runner is %s already, before anything is fetched", async (ownVersion) => {
    const { fetch, asked } = release();
    await refused({ fetch, ownVersion }, /not newer/);
    expect(asked).toEqual([]);
  });

  it("is cut off at 256 MiB, whatever the release says of its size, and before it when it says so", async () => {
    const piece = new Uint8Array(8 * 1024 * 1024);
    let sent = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            sent += piece.length;
            c.enqueue(piece);
          },
        }),
      );
    // Counted, not written: a write to the disk for each piece would take long.
    await refused({ fetch: release({ files: { [cloudnetAsset("amd64")]: endless } }).fetch }, /larger than 268435456 bytes/, null);
    expect(sent).toBeLessThanOrEqual(256 * 1024 * 1024 + 3 * piece.length);
    sent = 0;
    const said = () => new Response(endless().body, { headers: { "Content-Length": String(256 * 1024 * 1024 + 1) } });
    await refused({ fetch: release({ files: { [cloudnetAsset("amd64")]: said } }).fetch }, /larger than 268435456 bytes/, null);
    expect(sent).toBeLessThanOrEqual(2 * piece.length);
    const long = () => new Response("#".repeat(2000));
    await refused({ fetch: release({ files: { [MANIFEST_NAME]: long } }).fetch }, /larger than 1024 bytes/, null);
  }, 60_000);

  it("fails with the release's answer when an asset is not there, and when the download takes too long", async () => {
    await refused({ fetch: release({ files: { [MANIFEST_NAME]: () => new Response(null, { status: 404 }) } }).fetch }, /answered 404/, null);
    const hangs = (async (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    await refused({ fetch: hangs, maxMs: 50 }, /not downloaded within/, null);
  });

  it("is refused when the release redirects to an address without TLS", async () => {
    const plain = () => {
      const res = new Response("x");
      Object.defineProperty(res, "url", { value: "http://elsewhere.test/x" });
      return res;
    };
    await refused({ fetch: release({ files: { [MANIFEST_NAME]: plain } }).fetch }, /https/);
  });

  it("is gone after a helper that refused it too", async () => {
    await expect(
      update({
        install: async () => {
          throw new Error("no");
        },
      }),
    ).rejects.toThrow("no");
    expect(await readdir(dir)).toEqual([]);
  });

  it("comes from the project's releases; tests name another https address", () => {
    expect(releaseBase(undefined)).toBe(RELEASE_BASE);
    expect(releaseBase("")).toBe(RELEASE_BASE);
    expect(releaseBase("https://172.31.250.1:8443/test/releases")).toBe("https://172.31.250.1:8443/test/releases");
    for (const bad of ["http://releases.test", "file:///etc", "https://releases.test/a b", "https://releases.test/../x"]) {
      expect(() => releaseBase(bad), bad).toThrow(/AETHERA_RELEASE_BASE/);
    }
  });
});

const CONFIG: CloudnetConfig = {
  cloudnetDir: "/opt/cloudnet",
  restUrl: "http://127.0.0.1:2812",
  cloudnetVersion: "4.0.0-RC17",
  proxyPort: 25565,
  sshPorts: [22],
  nodePort: 1410,
  restPort: 2812,
  wireguardPort: 51820,
  eulaAcceptedAt: "2026-12-13T10:00:00Z",
};
const LIST = { opened: [], fixed: [] };

describe("the folder of an update", () => {
  it("is taken away, and one that is not there is no error", async () => {
    await mkdir(path.join(updateDir, "a"), { recursive: true });
    await writeFile(path.join(updateDir, "a", "b"), "x");
    await clearUpdate(updateDir);
    await clearUpdate(updateDir);
    expect(await readdir(dir)).toEqual([]);
  });

  // As root nothing is kept from it: the tests run as another user there.
  it.skipIf(!linux || process.getuid?.() === 0)("is taken away also when the runner before took the write bit from it, and from a folder in it", async () => {
    const elsewhere = path.join(dir, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, "kept"), "x");
    await chmod(elsewhere, 0o500);
    await mkdir(path.join(updateDir, "a"), { recursive: true });
    await writeFile(path.join(updateDir, "a", "b"), "x");
    await symlink(elsewhere, path.join(updateDir, "link"));
    await chmod(path.join(updateDir, "a"), 0o500);
    await chmod(updateDir, 0o500);
    await clearUpdate(updateDir);
    // A link in it is a name to remove, not a folder to open up.
    expect(await readdir(dir)).toEqual(["elsewhere"]);
    expect(await readdir(elsewhere)).toEqual(["kept"]);
    expect((await stat(elsewhere)).mode & 0o777).toBe(0o500);
    await chmod(elsewhere, 0o700);
  });
});

/** The runner's handlers, over a helper that answers `answer` and an update that asks for the helper at once. */
function handlers(
  o: {
    helper?: (r: HelperRequest, o: { totalMs: number }) => Promise<HelperCall>;
    answer?: HelperAnswer;
    fetchUpdate?: (pin: typeof PIN, install: () => Promise<void>) => Promise<void>;
    lastUpdate?: () => Promise<LastUpdate | null>;
    diskBusy?: () => boolean;
    disk?: Partial<Parameters<typeof createCloudnetHandlers>[0]["disk"]>;
    cloudnet?: Pick<Parameters<typeof createCloudnetHandlers>[0], "cloudnetUpdates" | "cloudnetVersion">;
  } = {},
) {
  const asked: { r: HelperRequest; totalMs: number }[] = [];
  const helper =
    o.helper ??
    (async (r: HelperRequest, how: { totalMs: number }): Promise<HelperCall> => {
      asked.push({ r, totalMs: how.totalMs });
      const answer: HelperAnswer = r.verb === "update" ? (o.answer ?? { ok: true, state: "updating" }) : { ok: true, ports: LIST };
      return { answer, closed: Promise.resolve() };
    });
  const h = createCloudnetHandlers({
    config: CONFIG,
    relay: { call: vi.fn() },
    bulk: { upload: vi.fn(), download: vi.fn() },
    helper,
    store: new StateStore(dir, {} as RunnerState),
    update: o.fetchUpdate ?? ((_pin, install) => install()),
    lastUpdate: o.lastUpdate ?? (async () => null),
    disk: { ...noDisk(), ...o.disk },
    diskBusy: o.diskBusy ?? (() => false),
    ...o.cloudnet,
  });
  return { h, asked };
}

describe("the order cloudnet.update", () => {
  it("is a CloudNet runner's, answers that it updates, and the panel waits 10 minutes for it", () => {
    expect(ordersFor("cloudnet").has("cloudnet.update")).toBe(true);
    expect(ordersFor("servers").has("cloudnet.update")).toBe(false);
    expect(orderTimeoutMs("cloudnet.update", {})).toBe(600_000);
    const parse = ORDER_RESULTS["cloudnet.update"];
    expect(parse({ state: "updating" })).toEqual({ state: "updating" });
    for (const bad of [{ state: "current" }, {}, { state: "updating", x: 1 }, null]) expect(() => parse(bad)).toThrow();
  });

  it("waits for another time while a backup is made or restored, which it would cut short", async () => {
    let busy = true;
    const { h, asked } = handlers({ diskBusy: () => busy });
    await expect(h["cloudnet.update"](PIN)).rejects.toMatchObject({ code: "UPDATE_REFUSED", message: expect.stringMatching(/backup/) });
    expect(asked).toEqual([]);
    busy = false;
    expect(await h["cloudnet.update"](PIN)).toEqual({ state: "updating" });
  });

  it("names a version and both SHA-256s, and nothing else", async () => {
    expect(parseReleasePin(PIN)).toEqual(PIN);
    const { h, asked } = handlers();
    for (const bad of [
      {},
      { version: "1.5.0" },
      { ...PIN, version: "v1.5.0" },
      { ...PIN, sha256: { amd64: PIN.sha256.amd64 } },
      { ...PIN, sha256: { ...PIN.sha256, arm64: "A".repeat(64) } },
      { ...PIN, sha256: { ...PIN.sha256, riscv: "a".repeat(64) } },
      { ...PIN, base: "https://elsewhere.test" },
    ]) {
      await expect(h["cloudnet.update"](bad), JSON.stringify(bad)).rejects.toMatchObject({ code: "REFUSED" });
    }
    expect(asked).toEqual([]);
  });

  it("asks the helper for that version once the build is there", async () => {
    const fetched: unknown[] = [];
    const { h, asked } = handlers({
      fetchUpdate: async (pin, install) => {
        fetched.push(pin);
        await install();
      },
    });
    expect(await h["cloudnet.update"](PIN)).toEqual({ state: "updating" });
    expect(fetched).toEqual([PIN]);
    expect(asked.map((a) => a.r)).toEqual([{ verb: "update", version: "1.5.0" }]);
    expect(asked[0].totalMs).toBeGreaterThan(HELPER_UPDATE_ASK_MAX_MS - 5000);
    expect(asked[0].totalMs).toBeLessThanOrEqual(HELPER_UPDATE_ASK_MAX_MS);
  });

  it("hands on the helper's refusal, and may be given again then", async () => {
    const { h } = handlers({ answer: { ok: false, code: "UPDATE_REFUSED", message: "The version 1.5.0 is not newer" } });
    for (let i = 0; i < 2; i++) {
      const err = await h["cloudnet.update"](PIN).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "UPDATE_REFUSED" });
      expect(answerError(err)).toMatchObject({ code: "UPDATE_REFUSED", message: "The version 1.5.0 is not newer" });
    }
  });

  it("runs one update at a time, from the download on", async () => {
    let go!: () => void;
    const downloaded = new Promise<void>((resolve) => (go = resolve));
    const { h, asked } = handlers({
      fetchUpdate: async (_pin, install) => {
        await downloaded;
        await install();
      },
    });
    const first = h["cloudnet.update"](PIN);
    await expect(h["cloudnet.update"](PIN)).rejects.toMatchObject({ code: "UPDATE_REFUSED", message: expect.stringMatching(/under way/) });
    // A port is opened meanwhile: the download holds nothing back.
    expect(await h["cloudnet.ports"]({})).toEqual(LIST);
    go();
    await first;
    expect(asked.map((a) => a.r.verb)).toEqual(["ports", "update"]);
  });

  it("sends the helper nothing more once it updates: this runner is about to be replaced; after 300 s it does again", async () => {
    vi.useFakeTimers();
    const { h, asked } = handlers();
    await h["cloudnet.update"](PIN);
    const next = h["cloudnet.ports"]({}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(HELPER_ASK_MAX_MS);
    expect(await next).toMatchObject({ code: "HELPER_BUSY", message: expect.stringMatching(/not sent/) });
    await expect(h["cloudnet.update"](PIN)).rejects.toMatchObject({ code: "UPDATE_REFUSED" });
    expect(asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_RUNTIME_MAX_MS - HELPER_ASK_MAX_MS);
    expect(await h["cloudnet.ports"]({})).toEqual(LIST);
    expect(await h["cloudnet.update"](PIN)).toEqual({ state: "updating" });
  });

  it("holds the next request back as long as an update may run when the helper did not answer it: 300 s, not 90", async () => {
    vi.useFakeTimers();
    const asked: HelperRequest[] = [];
    const { h } = handlers({
      helper: async (r) => {
        asked.push(r);
        return r.verb === "update"
          ? { answer: { ok: false, code: "HELPER_UNREACHABLE", message: "It did not answer within 90 s" }, closed: new Promise<void>(() => {}) }
          : { answer: { ok: true, ports: LIST }, closed: Promise.resolve() };
      },
    });
    await expect(h["cloudnet.update"](PIN)).rejects.toMatchObject({ code: "HELPER_UNREACHABLE" });
    await vi.advanceTimersByTimeAsync(HELPER_RUNTIME_MAX_MS + 1000);
    const early = h["cloudnet.ports"]({}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(HELPER_ASK_MAX_MS);
    expect(await early).toMatchObject({ code: "HELPER_BUSY" });
    expect(asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(HELPER_UPDATE_RUNTIME_MAX_MS - HELPER_RUNTIME_MAX_MS - HELPER_ASK_MAX_MS);
    expect(await h["cloudnet.ports"]({})).toEqual(LIST);
  });

  it("ends, the helper's check and its wait included, before the panel gives up", async () => {
    const { UPDATE_RESTART_DELAY_MS, UPDATE_WAIT_MS } = await import("@/host/cloudnet/helper/update");
    const { PROGRAM_TIMEOUT_MS } = await import("@/host/cloudnet/helper/system");
    expect(HELPER_UPDATE_SEND_MIN_MS).toBeLessThan(HELPER_UPDATE_ASK_MAX_MS);
    expect(DOWNLOAD_MAX_MS + HELPER_UPDATE_ASK_MAX_MS).toBeLessThan(orderTimeoutMs("cloudnet.update", {}));
    // Until the rolled-back runner is started again, too (node-update.service.ts, UPDATE_TIMEOUT_MS: 10 min).
    expect(DOWNLOAD_MAX_MS + HELPER_UPDATE_ASK_MAX_MS + UPDATE_RESTART_DELAY_MS + UPDATE_WAIT_MS + 2 * PROGRAM_TIMEOUT_MS).toBeLessThan(600_000);
  });

  it("goes to the helper's socket as its verb and version alone", async () => {
    const net = await import("node:net");
    const at = process.platform === "win32" ? `\\\\.\\pipe\\aethera-cn-update-${process.pid}-${Date.now()}` : path.join(dir, "h.sock");
    let line = "";
    const server = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        line += chunk.toString("utf-8");
        socket.end('{"ok":true,"state":"updating"}\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(at, resolve));
    try {
      const call = await askHelper({ verb: "update", version: "1.5.0", extra: 1 } as never, { socketPath: at });
      expect(call.answer).toEqual({ ok: true, state: "updating" });
      expect(line).toBe('{"verb":"update","version":"1.5.0"}\n');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("what a CloudNet runner says of its last update", () => {
  const failed = (version: string): LastUpdate => ({ version, ok: false, at: "2026-12-13T10:00:00.000Z", reason: "The new runner had no session" });

  it("is a failed one to a newer version than its own, with why, as the panel reads it", async () => {
    const { h } = handlers({ lastUpdate: async () => failed("99.0.0") });
    const said = await h["node.version"]({});
    expect(said).toMatchObject({ version: RUNNER_VERSION, updateFailed: { version: "99.0.0", error: "The new runner had no session" } });
    expect(parseVersion(said).updateFailed).toEqual({ version: "99.0.0", error: "The new runner had no session" });
  });

  it.each([
    ["one that worked", async () => ({ version: "99.0.0", ok: true as const, at: "2026-12-13T10:00:00.000Z" })],
    ["one to its own version, which was installed by hand since", async () => failed(RUNNER_VERSION)],
    ["none", async () => null],
    ["one it cannot read", async () => Promise.reject(new Error("EACCES"))],
  ])("is not %s", async (_what, lastUpdate) => {
    const { h } = handlers({ lastUpdate });
    expect(await h["node.version"]({})).not.toHaveProperty("updateFailed");
  });

  it("is not the one before while another is under way: the panel would end that one with it", async () => {
    let go!: () => void;
    const downloaded = new Promise<void>((resolve) => (go = resolve));
    const { h } = handlers({ lastUpdate: async () => failed("99.0.0"), fetchUpdate: () => downloaded.then(() => Promise.reject(new Error("404"))) });
    const under = h["cloudnet.update"]({ ...PIN, version: "99.0.0" }).catch(() => {});
    expect(await h["node.version"]({})).not.toHaveProperty("updateFailed");
    go();
    await under;
    expect(await h["node.version"]({})).toHaveProperty("updateFailed");
  });

  it("names an image or a version, never both nor neither", () => {
    const image = `ghcr.io/jaameypr/aethera-runner@sha256:${"1".repeat(64)}`;
    expect(parseVersion({ version: "1.4.0", updateFailed: { image, error: "x" } }).updateFailed).toEqual({ image, error: "x" });
    for (const bad of [{ error: "x" }, { image, version: "1.5.0", error: "x" }, { version: "latest", error: "x" }, { version: "1.5.0" }, { version: "1.5.0", error: "x".repeat(301) }]) {
      expect(() => parseVersion({ version: "1.4.0", updateFailed: bad }), JSON.stringify(bad)).toThrow();
    }
  });
});

describe("the orders of an update of CloudNet itself", () => {
  const ORDER = { id: "abcdef0123456789", version: "4.0.0-RC17", digest: "a".repeat(64) };
  const STATE = { installed: "4.0.0-RC16", running: null, last: null };

  it("ask the helper by id and version, never by file or address, and hand on the state", async () => {
    let install: ((order: { id: string; version: string }) => Promise<void>) | undefined;
    const start = vi.fn(async (order: typeof ORDER) => {
      await install!(order);
      return { state: "updating" as const };
    });
    const { h, asked } = handlers({
      helper: async (r) => {
        asked.push({ r, totalMs: 0 });
        return { answer: { ok: true, state: "updating" }, closed: Promise.resolve() };
      },
      cloudnet: {
        cloudnetUpdates: (i) => {
          install = i;
          return { start, state: async () => STATE, underWay: async () => false, downloading: false };
        },
      },
    });
    expect(await h["cloudnet.updateCloudnet"](ORDER)).toEqual({ state: "updating" });
    expect(asked.map((a) => a.r)).toEqual([{ verb: "updateCloudnet", id: ORDER.id, version: ORDER.version }]);
    expect(await h["cloudnet.updateState"]({})).toEqual(STATE);
    // The helper is free again at once, unlike after an update of the runner.
    await h["cloudnet.restart"]({}).catch(() => {});
    expect(asked).toHaveLength(2);
    for (const bad of [{}, { ...ORDER, url: "https://example.com" }, { ...ORDER, version: "" }]) {
      await expect(h["cloudnet.updateCloudnet"](bad)).rejects.toMatchObject({ code: "REFUSED" });
    }
    await expect(h["cloudnet.updateState"]({ x: 1 })).rejects.toMatchObject({ code: "REFUSED" });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("are refused by a runner without them", async () => {
    const { h } = handlers();
    await expect(h["cloudnet.updateCloudnet"](ORDER)).rejects.toMatchObject({ code: "REFUSED" });
    await expect(h["cloudnet.updateState"]({})).rejects.toMatchObject({ code: "REFUSED" });
  });

  describe("and a backup or a restore", () => {
    const RELEASE: CloudnetRelease = { version: ORDER.version, files: [{ name: "x.jar", url: "https://files.test/x.jar", sha256: "a".repeat(64), to: "x.jar" }] };
    const OF = { service: "Survival-1", backup: "b".repeat(24) };

    /** A node whose downloads and backups take as long as the test says. */
    async function node() {
      let downloaded!: () => void;
      const download = new Promise<never>((_, reject) => (downloaded = () => reject(new Error("404"))));
      // It may end before anybody asked for it.
      download.catch(() => {});
      let done!: () => void;
      const work = new Promise<void>((resolve) => (done = resolve));
      let jobs = 0;
      const job = vi.fn(async () => {
        jobs++;
        await work;
        jobs--;
        return {};
      });
      const helperDir = path.join(dir, "helper");
      await mkdir(helperDir, { recursive: true });
      const { h, asked } = handlers({
        diskBusy: () => jobs > 0,
        disk: { "cloudnet.backups.create": job, "cloudnet.backups.restore": job },
        cloudnet: {
          cloudnetUpdates: (install, diskBusy) =>
            new CloudnetUpdates({
              dir: path.join(dir, "cloudnet"),
              helperDir,
              installed: async () => "4.0.0-RC16",
              install,
              diskBusy,
              fetch: () => download,
              releases: [RELEASE],
            }),
        },
      });
      const update = () => h["cloudnet.updateCloudnet"]({ ...ORDER, digest: releaseDigest(RELEASE) });
      return { h, asked, job, update, downloaded, done, helperDir };
    }

    it.each(["cloudnet.backups.create", "cloudnet.backups.restore"] as const)("keep each other out: %s", async (order) => {
      const { h, job, update, downloaded, done, helperDir } = await node();
      const first = h[order](OF);
      await vi.waitFor(() => expect(job).toHaveBeenCalledTimes(1));
      await expect(update()).rejects.toMatchObject({ code: "BACKUP_BUSY", message: expect.stringMatching(/backup/) });
      done();
      await first;

      // Its download…
      expect(await update()).toEqual({ state: "updating" });
      await expect(h[order](OF)).rejects.toMatchObject({ code: "NODE_UPDATING" });
      downloaded();
      await vi.waitFor(async () => expect((await h["cloudnet.updateState"]({})) as CloudnetUpdateState).toMatchObject({ running: null }));
      // …and root's part, also one the runner was started in the middle of.
      await writeWork(helperDir, { id: ORDER.id, from: "4.0.0-RC16", version: ORDER.version, phase: "stopping" });
      await expect(h[order](OF)).rejects.toMatchObject({ code: "NODE_UPDATING" });
      expect(job).toHaveBeenCalledTimes(1);
      await rm(path.join(helperDir, "cloudnet-update"), { recursive: true });
      await h[order](OF);
      expect(job).toHaveBeenCalledTimes(2);
    });

    it("of which one at most begins when both are asked for at once, whichever is first", async () => {
      for (const updateFirst of [true, false]) {
        const { h, job, update, downloaded, done } = await node();
        const backup = () => h["cloudnet.backups.restore"](OF);
        const both = updateFirst ? [update(), backup()] : [backup(), update()];
        // The one that began goes on until the test says so; the other is refused.
        const refused = await Promise.race(both.map((one) => one.then(() => new Promise<never>(() => {}), (err: HostError) => err.code)));
        expect(["BACKUP_BUSY", "NODE_UPDATING"]).toContain(refused);
        const updating = ((await h["cloudnet.updateState"]({})) as CloudnetUpdateState).running !== null;
        expect([updating, job.mock.calls.length > 0].filter(Boolean)).toHaveLength(1);
        downloaded();
        done();
        await Promise.allSettled(both);
        await vi.waitFor(async () => expect((await h["cloudnet.updateState"]({})) as CloudnetUpdateState).toMatchObject({ running: null }));
      }
    });

    it("no backup begins while the runner itself is replaced, which would cut it short", async () => {
      let go!: () => void;
      const downloaded = new Promise<void>((resolve) => (go = resolve));
      const job = vi.fn(async () => ({}));
      const { h } = handlers({ fetchUpdate: () => downloaded.then(() => Promise.reject(new Error("404"))), disk: { "cloudnet.backups.create": job } });
      const under = h["cloudnet.update"](PIN).catch(() => {});
      await expect(h["cloudnet.backups.create"](OF)).rejects.toMatchObject({ code: "NODE_UPDATING" });
      go();
      await under;
      await h["cloudnet.backups.create"](OF);
      expect(job).toHaveBeenCalledTimes(1);
    });

    it("the list, a download and a deletion of backups go on", async () => {
      const { h } = handlers({ disk: { "cloudnet.backups.list": async () => ({ backups: [], running: [] }) }, cloudnet: { cloudnetUpdates: () => ({ start: vi.fn(), state: async () => STATE, underWay: async () => true, downloading: true }) } });
      expect(await h["cloudnet.backups.list"]({})).toEqual({ backups: [], running: [] });
    });
  });

  it("the node's version is the one of root's record now, not of when the runner started", async () => {
    const { h } = handlers({ cloudnet: { cloudnetVersion: async () => "4.0.0-RC18" } });
    expect(await h["node.version"]({})).toMatchObject({ cloudnetVersion: "4.0.0-RC18" });
  });
});
