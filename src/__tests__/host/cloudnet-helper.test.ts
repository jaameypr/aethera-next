import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { HostError } from "@/host/errors";
import type { PortSpec } from "@/host/protocol/cloudnet";
import type { CloudnetConfig } from "@/host/cloudnet/config";
import type { HelperSystem, RuleOwner } from "@/host/cloudnet/helper/system";

// The root helper of a CloudNet node: the one piece that runs as root. It
// reads one request line from the runner over a socket, checks the port
// rules itself (it never trusts the runner), keeps the ports it opened in its
// own book, runs ufw or systemctl with a fixed argv, and answers one JSON
// line. The runner reaches it through helper-client.ts.

const exec = vi.hoisted(() => ({ calls: [] as { file: string; args: string[]; options: Record<string, unknown> }[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn((file: string, args: string[], options: Record<string, unknown>, done: (...a: unknown[]) => void) => {
      exec.calls.push({ file, args, options });
      queueMicrotask(() => done(null, "Rule added\nRule added (v6)\n", ""));
      return {};
    }),
  };
});

const { parseHelperRequest, parseHelperAnswer, HELPER_LINE_MAX, HELPER_RUNTIME_MAX_MS } = await import("@/host/cloudnet/helper/request");
const { PortBook, HELPER_STATE_DIR, PORTS_FILE, LOCK_SUFFIX, BOOK_LOCK_WAIT_MS } = await import("@/host/cloudnet/helper/ports");
const { cloudnetUpdateSystem, realSystem, ruleOwner, PROGRAM_TIMEOUT_MS, syncDisk, UFW_RULE_FILES } = await import("@/host/cloudnet/helper/system");
const { SERVICE_STOP_SECONDS } = await import("@/host/cloudnet/helper/cloudnet-files");
const install = await import("@/lib/nodes/install-cloudnet");
const { runHelper, HELPER_READ_TIMEOUT_MS } = await import("@/host/cloudnet/helper/main");
const { takeLock } = await import("@/host/cloudnet/helper/lock");
const { peerProblem, peerUid } = await import("@/host/cloudnet/helper/peer");
const { askHelper, HELPER_SOCKET } = await import("@/host/cloudnet/helper-client");

const CONFIG: CloudnetConfig = {
  cloudnetDir: "/opt/cloudnet",
  restUrl: "http://127.0.0.1:2812",
  cloudnetVersion: "4.0.0-RC17",
  proxyPort: 25565,
  sshPorts: [2222],
  nodePort: 1410,
  restPort: 2812,
  wireguardPort: 51820,
  eulaAcceptedAt: "2026-12-13T10:00:00Z",
};

const linux = process.platform === "linux";
let dir: string;
let bookFile: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-cloudnet-helper-"));
  bookFile = path.join(dir, "state", PORTS_FILE);
  exec.calls.length = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

/** A HelperSystem that notes every call, and fails the ones named. */
function recordingSystem(fails: { allow?: boolean; delete?: boolean; restart?: boolean } = {}, rule: RuleOwner = "none") {
  const calls: string[] = [];
  const system = {
    // Read from ufw's files: not a change, so not among the calls.
    existingRule: vi.fn(async (): Promise<RuleOwner> => rule),
    ufwAllow: vi.fn(async (s: PortSpec) => {
      calls.push(`allow ${s.port}/${s.proto}`);
      if (fails.allow) throw new Error("ERROR: Could not load logging rules");
    }),
    ufwDelete: vi.fn(async (s: PortSpec) => {
      calls.push(`delete ${s.port}/${s.proto}`);
      if (fails.delete) throw new Error("ERROR: problem running iptables");
    }),
    restartCloudnet: vi.fn(async () => {
      calls.push("restart");
      if (fails.restart) throw new Error("Failed to restart cloudnet.service: Unit not found.");
    }),
    restartRunner: vi.fn(async () => {
      calls.push("restart runner");
    }),
  };
  return { system, calls };
}

/** The helper over a pair of streams: what it answered, as lines. */
async function ask(
  sent: string | null,
  options: { system?: HelperSystem; config?: CloudnetConfig; end?: boolean; lockWaitMs?: number } & Pick<
    Parameters<typeof runHelper>[0],
    "update" | "updateCloudnet" | "cloudnetUpdating" | "cluster"
  > = {},
) {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on("data", (chunk: Buffer) => chunks.push(chunk));
  const ended = new Promise<void>((resolve) => output.on("end", resolve));
  const logs: string[] = [];
  const done = runHelper({
    input,
    output,
    admit: async () => null,
    config: async () => options.config ?? CONFIG,
    book: bookFile,
    lockWaitMs: options.lockWaitMs,
    system: options.system ?? recordingSystem().system,
    update: options.update,
    updateCloudnet: options.updateCloudnet,
    cloudnetUpdating: options.cloudnetUpdating,
    cluster: options.cluster,
    log: (line) => logs.push(line),
  });
  if (sent !== null) {
    input.write(sent);
    if (options.end) input.end();
  }
  await done;
  await ended;
  const text = Buffer.concat(chunks).toString("utf-8");
  return { text, answer: JSON.parse(text) as Record<string, unknown>, logs };
}

async function bookText(): Promise<string | null> {
  return readFile(bookFile, "utf-8").catch(() => null);
}

const FIXED = [
  { port: 2222, proto: "tcp", reason: "ssh" },
  { port: 25565, proto: "tcp", reason: "proxy" },
];

describe("a request to the helper", () => {
  it("is one of its verbs, with exactly their fields", () => {
    expect(parseHelperRequest('{"verb":"restart"}')).toEqual({ verb: "restart" });
    expect(parseHelperRequest('{"verb":"ports"}')).toEqual({ verb: "ports" });
    expect(parseHelperRequest('{"verb":"openPort","port":25570,"proto":"tcp"}')).toEqual({
      verb: "openPort",
      port: 25570,
      proto: "tcp",
    });
    expect(parseHelperRequest('{"verb":"closePort","port":25570,"proto":"udp"}')).toEqual({
      verb: "closePort",
      port: 25570,
      proto: "udp",
    });
    expect(parseHelperRequest('{"verb":"update","version":"1.5.0"}')).toEqual({ verb: "update", version: "1.5.0" });
    expect(parseHelperRequest('{"verb":"updateCloudnet","id":"abcdef0123456789","version":"4.0.0-RC17"}')).toEqual({
      verb: "updateCloudnet",
      id: "abcdef0123456789",
      version: "4.0.0-RC17",
    });
  });

  it.each([
    ['{"verb":"updateCloudnet","version":"4.0.0-RC17"}', "an update of CloudNet without its id"],
    ['{"verb":"updateCloudnet","id":"../../etc/cron.d","version":"4.0.0-RC17"}', "an id that is a path"],
    ['{"verb":"updateCloudnet","id":"abcdef0123456789","version":""}', "an empty version"],
    ['{"verb":"updateCloudnet","id":"abcdef0123456789","version":"4.0.0-RC17","url":"https://example.com"}', "an address for CloudNet"],
    ['{"verb":"openPort","port":25570,"proto":"tcp","x":1}', "an extra field"],
    ['{"verb":"restart","port":1}', "a field restart does not take"],
    ['{"verb":"openPort","port":25570}', "a missing field"],
    ['{"verb":"openPort","port":"25570","proto":"tcp"}', "a port as text"],
    ['{"verb":"openPort","port":25570.5,"proto":"tcp"}', "a port that is no integer"],
    ['{"verb":"openPort","port":0,"proto":"tcp"}', "port 0"],
    ['{"verb":"openPort","port":65536,"proto":"tcp"}', "a port above 65535"],
    ['{"verb":"openPort","port":25570,"proto":"sctp"}', "another protocol"],
    ['{"verb":"upgrade"}', "a verb it does not know"],
    ['{"verb":"update"}', "an update without a version"],
    ['{"verb":"__proto__"}', "a prototype key as verb"],
    ['{"verb":"restart"', "invalid JSON"],
    ['["restart"]', "a list"],
    ["null", "null"],
    ['"restart"', "a text"],
  ])("refuses %s (%s)", (line) => {
    expect(() => parseHelperRequest(line)).toThrow();
  });

  it(`takes a line of at most ${4096} bytes`, () => {
    expect(HELPER_LINE_MAX).toBe(4096);
    const padded = `{"verb":"ports"}${" ".repeat(4096 - 16)}`;
    expect(Buffer.byteLength(padded)).toBe(4096);
    expect(parseHelperRequest(padded)).toEqual({ verb: "ports" });
    expect(() => parseHelperRequest(`${padded} `)).toThrow(/4096/);
    // Counted in bytes, not characters.
    expect(() => parseHelperRequest(`{"verb":"ports"}${"é".repeat(2041)}`)).toThrow(/4096/);
  });
});

describe("an answer of the helper", () => {
  it("is exactly ok with ports or a state, or a code and a message", () => {
    const ports = { opened: [{ port: 25570, proto: "tcp" }], fixed: FIXED };
    expect(parseHelperAnswer(JSON.stringify({ ok: true, ports }))).toEqual({ ok: true, ports });
    expect(parseHelperAnswer('{"ok":true,"state":"restarting"}')).toEqual({ ok: true, state: "restarting" });
    expect(parseHelperAnswer('{"ok":false,"code":"RESERVED_PORT","message":"no"}')).toEqual({
      ok: false,
      code: "RESERVED_PORT",
      message: "no",
    });
    for (const bad of [
      '{"ok":true,"state":"updated"}',
      '{"ok":true,"ports":{"opened":[],"fixed":[]},"x":1}',
      '{"ok":false,"code":"lower","message":"no"}',
      '{"ok":false,"code":"RESERVED_PORT"}',
      '{"ok":"yes"}',
      "{",
    ]) {
      expect(() => parseHelperAnswer(bad), bad).toThrow();
    }
  });
});

describe("the helper", () => {
  it("opens a port: ufw allows it once, the book keeps it, and it answers the list", async () => {
    const { system, calls } = recordingSystem();
    const { text, answer } = await ask('{"verb":"openPort","port":25570,"proto":"tcp"}\n', { system });
    expect(calls).toEqual(["allow 25570/tcp"]);
    expect(system.ufwAllow).toHaveBeenCalledWith({ port: 25570, proto: "tcp" });
    expect(answer).toEqual({ ok: true, ports: { opened: [{ port: 25570, proto: "tcp" }], fixed: FIXED } });
    // One JSON line, nothing else.
    expect(text.endsWith("\n")).toBe(true);
    expect(text.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse((await bookText())!)).toEqual({ opened: [{ port: 25570, proto: "tcp" }] });
  });

  it("keeps its book sorted, tcp before udp, then by port, at mode 0600", async () => {
    for (const [port, proto] of [
      [30000, "udp"],
      [25570, "tcp"],
      [25570, "udp"],
      [24454, "udp"],
      [30000, "tcp"],
    ] as const) {
      const { answer } = await ask(JSON.stringify({ verb: "openPort", port, proto }) + "\n");
      expect(answer.ok).toBe(true);
    }
    expect(JSON.parse((await bookText())!).opened).toEqual([
      { port: 25570, proto: "tcp" },
      { port: 30000, proto: "tcp" },
      { port: 24454, proto: "udp" },
      { port: 25570, proto: "udp" },
      { port: 30000, proto: "udp" },
    ]);
    if (linux) expect((await stat(bookFile)).mode & 0o777).toBe(0o600);
  });

  it("refuses to open SSH's port, and never runs ufw for it", async () => {
    const { system, calls } = recordingSystem();
    const { answer } = await ask('{"verb":"openPort","port":2222,"proto":"tcp"}\n', { system });
    expect(answer).toMatchObject({ ok: false, code: "RESERVED_PORT" });
    expect(calls).toEqual([]);
    expect(await bookText()).toBeNull();
  });

  it.each([
    [1410, "tcp"],
    [2812, "udp"],
    [51820, "udp"],
    [1023, "tcp"],
    [80, "udp"],
  ])("refuses to open %s/%s", async (port, proto) => {
    const { system, calls } = recordingSystem();
    const { answer } = await ask(JSON.stringify({ verb: "openPort", port, proto }) + "\n", { system });
    expect(answer).toMatchObject({ ok: false, code: "RESERVED_PORT" });
    expect(calls).toEqual([]);
  });

  it("refuses CloudNet's own ports even when its config names others", async () => {
    const config = { ...CONFIG, nodePort: 1411, restPort: 2813, wireguardPort: 51821 };
    const { system, calls } = recordingSystem();
    for (const [port, proto] of [
      [1410, "tcp"],
      [2812, "tcp"],
      [51820, "udp"],
    ] as const) {
      const { answer } = await ask(JSON.stringify({ verb: "openPort", port, proto }) + "\n", { system, config });
      expect(answer, `${port}/${proto}`).toMatchObject({ ok: false, code: "RESERVED_PORT" });
    }
    expect(calls).toEqual([]);
  });

  it("refuses to close the proxy's port or SSH's, on either protocol", async () => {
    const { system, calls } = recordingSystem();
    for (const line of [
      '{"verb":"closePort","port":25565,"proto":"tcp"}',
      '{"verb":"closePort","port":2222,"proto":"tcp"}',
      '{"verb":"closePort","port":2222,"proto":"udp"}',
    ]) {
      const { answer } = await ask(`${line}\n`, { system });
      expect(answer, line).toMatchObject({ ok: false, code: "FIXED_PORT" });
    }
    expect(calls).toEqual([]);
  });

  it("closes only a port it opened: ufw deletes it, then the book drops it", async () => {
    const { system, calls } = recordingSystem();
    expect((await ask('{"verb":"closePort","port":25570,"proto":"tcp"}\n', { system })).answer).toMatchObject({
      ok: false,
      code: "NOT_OPENED",
    });
    expect(calls).toEqual([]);
    await ask('{"verb":"openPort","port":25570,"proto":"tcp"}\n', { system });
    await ask('{"verb":"openPort","port":25570,"proto":"udp"}\n', { system });
    const { answer } = await ask('{"verb":"closePort","port":25570,"proto":"tcp"}\n', { system });
    expect(calls).toEqual(["allow 25570/tcp", "allow 25570/udp", "delete 25570/tcp"]);
    expect(answer).toEqual({ ok: true, ports: { opened: [{ port: 25570, proto: "udp" }], fixed: FIXED } });
    expect(JSON.parse((await bookText())!)).toEqual({ opened: [{ port: 25570, proto: "udp" }] });
  });

  it("changes nothing for a port that is open already, or the proxy's", async () => {
    await ask('{"verb":"openPort","port":25570,"proto":"tcp"}\n');
    const { system, calls } = recordingSystem();
    for (const line of ['{"verb":"openPort","port":25570,"proto":"tcp"}', '{"verb":"openPort","port":25565,"proto":"tcp"}']) {
      const { answer } = await ask(`${line}\n`, { system });
      expect(answer).toEqual({ ok: true, ports: { opened: [{ port: 25570, proto: "tcp" }], fixed: FIXED } });
    }
    expect(calls).toEqual([]);
  });

  it(`refuses a port beyond the 64th, and runs no ufw for it`, async () => {
    const opened = Array.from({ length: 64 }, (_, i) => ({ port: 30000 + i, proto: "tcp" }));
    await writeBook({ opened });
    const { system, calls } = recordingSystem();
    const { answer } = await ask('{"verb":"openPort","port":40000,"proto":"tcp"}\n', { system });
    expect(answer).toMatchObject({ ok: false, code: "TOO_MANY_PORTS" });
    expect(calls).toEqual([]);
  });

  it.each([
    ['{"verb":"openPort","port":25570,"proto":"tcp","x":1}\n', "an extra field"],
    [`{"verb":"openPort","port":25570,"proto":"tcp"}${" ".repeat(5000 - 46)}\n`, "a 5000-byte line"],
    ['{"verb":"openPort","port":25570,\n', "invalid JSON"],
    ['{"verb":"shell","command":"id"}\n', "a verb it does not know"],
  ])("refuses %s (%s), with no ufw call", async (line) => {
    const { system, calls } = recordingSystem();
    const { answer } = await ask(line, { system });
    expect(answer).toMatchObject({ ok: false, code: "REFUSED" });
    expect(calls).toEqual([]);
    expect(await bookText()).toBeNull();
  });

  it("refuses a line longer than 4096 bytes before it ends, without waiting for the rest", async () => {
    const { system, calls } = recordingSystem();
    // No line break, and the input stays open: the helper answers anyway.
    const { answer } = await ask("x".repeat(5000), { system });
    expect(answer).toMatchObject({ ok: false, code: "REFUSED" });
    expect(String(answer.message)).toMatch(/4096/);
    expect(calls).toEqual([]);
  });

  it("takes a last line that the runner ended without a line break", async () => {
    const { answer } = await ask('{"verb":"ports"}', { end: true });
    expect(answer).toEqual({ ok: true, ports: { opened: [], fixed: FIXED } });
  });

  it("answers a timeout when no line arrives within 5 s", async () => {
    vi.useFakeTimers();
    expect(HELPER_READ_TIMEOUT_MS).toBe(5000);
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk));
    const { system, calls } = recordingSystem();
    let finished = false;
    const done = runHelper({
      input,
      output,
      admit: async () => null,
      config: async () => CONFIG,
      book: bookFile,
      system,
      log: () => {},
    }).then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    const answer = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
    expect(answer).toMatchObject({ ok: false, code: "TIMEOUT" });
    expect(calls).toEqual([]);
  });

  it("leaves the book as it was when ufw fails to open, after taking the rule away again", async () => {
    await ask('{"verb":"openPort","port":25570,"proto":"tcp"}\n');
    const before = await bookText();
    const { system, calls } = recordingSystem({ allow: true });
    const { answer } = await ask('{"verb":"openPort","port":25571,"proto":"tcp"}\n', { system });
    expect(answer).toMatchObject({ ok: false, code: "HOST_MESSAGE" });
    expect(String(answer.message)).toMatch(/Could not load logging rules/);
    expect(calls).toEqual(["allow 25571/tcp", "delete 25571/tcp"]);
    expect(await bookText()).toBe(before);
  });

  it("keeps a port in the book when ufw fails to open it and to take it away: it can still be closed", async () => {
    const { system, calls } = recordingSystem({ allow: true, delete: true });
    const { answer } = await ask('{"verb":"openPort","port":25571,"proto":"tcp"}\n', { system });
    expect(answer).toMatchObject({ ok: false, code: "HOST_MESSAGE" });
    expect(calls).toEqual(["allow 25571/tcp", "delete 25571/tcp"]);
    expect(JSON.parse((await bookText())!)).toEqual({ opened: [{ port: 25571, proto: "tcp" }] });
    // Later, with ufw working again, it closes.
    const closed = await ask('{"verb":"closePort","port":25571,"proto":"tcp"}\n');
    expect(closed.answer).toEqual({ ok: true, ports: { opened: [], fixed: FIXED } });
  });

  it("notes a port in the book before ufw opens it", async () => {
    let seen: string | null = "not asked";
    const system = {
      ufwAllow: async () => {
        seen = await bookText();
      },
      ufwDelete: async () => {},
      existingRule: async () => "none" as const,
      restartCloudnet: async () => {},
      restartRunner: async () => {},
    };
    await ask('{"verb":"openPort","port":25570,"proto":"tcp"}\n', { system: system as never });
    expect(JSON.parse(seen!)).toEqual({ opened: [{ port: 25570, proto: "tcp" }] });
  });

  it("keeps a port in the book when ufw fails to close it", async () => {
    await ask('{"verb":"openPort","port":25570,"proto":"tcp"}\n');
    const before = await bookText();
    const { system } = recordingSystem({ delete: true });
    const { answer } = await ask('{"verb":"closePort","port":25570,"proto":"tcp"}\n', { system });
    expect(answer).toMatchObject({ ok: false, code: "HOST_MESSAGE" });
    expect(await bookText()).toBe(before);
  });

  it("lists the ports", async () => {
    await ask('{"verb":"openPort","port":25570,"proto":"udp"}\n');
    const { system, calls } = recordingSystem();
    const { answer } = await ask('{"verb":"ports"}\n', { system });
    expect(answer).toEqual({ ok: true, ports: { opened: [{ port: 25570, proto: "udp" }], fixed: FIXED } });
    expect(calls).toEqual([]);
  });

  it("restarts CloudNet, and says a failed restart", async () => {
    const { system, calls } = recordingSystem();
    expect((await ask('{"verb":"restart"}\n', { system })).answer).toEqual({ ok: true, state: "restarting" });
    expect(calls).toEqual(["restart"]);
    const failing = recordingSystem({ restart: true });
    const { answer } = await ask('{"verb":"restart"}\n', { system: failing.system });
    expect(answer).toMatchObject({ ok: false, code: "HOST_MESSAGE", message: expect.stringMatching(/Unit not found/) });
  });

  it("takes an update of CloudNet in, and says when it does not", async () => {
    const line = '{"verb":"updateCloudnet","id":"abcdef0123456789","version":"4.0.0-RC17"}\n';
    const updateCloudnet = vi.fn(async () => {});
    expect((await ask(line, { updateCloudnet })).answer).toEqual({ ok: true, state: "updating" });
    expect(updateCloudnet).toHaveBeenCalledWith({ id: "abcdef0123456789", version: "4.0.0-RC17" });
    updateCloudnet.mockRejectedValueOnce(new HostError("UPDATE_REFUSED", "cloudnet.jar is not the one this build pins"));
    expect((await ask(line, { updateCloudnet })).answer).toMatchObject({ ok: false, code: "UPDATE_REFUSED", message: expect.stringMatching(/pins/) });
    expect((await ask(line)).answer).toMatchObject({ ok: false });
  });

  it("restarts neither CloudNet nor the runner into an update of CloudNet", async () => {
    const { system, calls } = recordingSystem();
    const update = vi.fn();
    for (const line of ['{"verb":"restart"}\n', '{"verb":"update","version":"9.9.9"}\n']) {
      const { answer } = await ask(line, { system, update, cloudnetUpdating: async () => true });
      expect(answer, line).toMatchObject({ ok: false, code: "UPDATE_REFUSED" });
    }
    expect(calls).toEqual([]);
    expect(update).not.toHaveBeenCalled();
  });

  it("changes no cluster and stops no CloudNet into an update of it", async () => {
    const cluster = { status: vi.fn(), wireguard: vi.fn(), keep: vi.fn(), config: vi.fn(async () => "restarting" as const), stop: vi.fn(async () => {}) };
    const requests = [
      { verb: "clusterConfig", clusterId: "3f0e8f1c-9c1e-4a7e-8d37-6f1f0a2b9c10", self: "Node-1", nodes: [], restart: true },
      { verb: "clusterLocal" },
      { verb: "stopCloudnet" },
    ];
    const answers = async (updating: boolean) => {
      const said = [];
      for (const request of requests) {
        said.push((await ask(`${JSON.stringify(request)}\n`, { cluster, cloudnetUpdating: async () => updating })).answer);
      }
      return said;
    };
    for (const answer of await answers(true)) expect(answer).toMatchObject({ ok: false, code: "UPDATE_REFUSED" });
    expect(cluster.config).not.toHaveBeenCalled();
    expect(cluster.stop).not.toHaveBeenCalled();
    // A revoked node is shut out all the same: that touches nothing of CloudNet, and does not wait.
    await ask(`${JSON.stringify({ verb: "wireguardKeep", peers: [] })}\n`, { cluster, cloudnetUpdating: async () => true });
    expect(cluster.keep).toHaveBeenCalledWith([]);
    for (const answer of await answers(false)) expect(answer).toMatchObject({ ok: true });
  });

  it("acts on no port when its book is not one it wrote", async () => {
    for (const text of ["{", '{"opened":[{"port":22,"proto":"tcp"}],"x":1}', '{"opened":[{"port":25570,"proto":"tcp"},{"port":25570,"proto":"tcp"}]}']) {
      await writeBook(text);
      const { system, calls } = recordingSystem();
      const { answer } = await ask('{"verb":"openPort","port":25571,"proto":"tcp"}\n', { system });
      expect(answer, text).toMatchObject({ ok: false, code: "HOST_MESSAGE" });
      expect(calls).toEqual([]);
    }
  });

  it("acts on no port when it cannot read the CloudNet config", async () => {
    const { system, calls } = recordingSystem();
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk));
    const done = runHelper({
      input,
      output,
      admit: async () => null,
      config: async () => {
        throw new Error("/etc/aethera-runner/cloudnet.json cannot be read (ENOENT)");
      },
      book: bookFile,
      system,
      log: () => {},
    });
    input.write('{"verb":"openPort","port":25570,"proto":"tcp"}\n');
    await done;
    expect(JSON.parse(Buffer.concat(chunks).toString("utf-8"))).toMatchObject({ ok: false, code: "HOST_MESSAGE" });
    expect(calls).toEqual([]);
  });

  it("finishes what it began, and ends, when the runner hangs up while ufw runs", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const calls: string[] = [];
    const system = {
      ufwAllow: async (s: PortSpec) => {
        // The runner gave up (its timeout) and reset the connection: both sides fail.
        input.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
        output.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        await new Promise((resolve) => setTimeout(resolve, 10));
        calls.push(`allow ${s.port}/${s.proto}`);
      },
      ufwDelete: async () => {
        calls.push("delete");
      },
      existingRule: async () => "none" as const,
      restartCloudnet: async () => {},
      restartRunner: async () => {},
    };
    const logs: string[] = [];
    const done = runHelper({ input, output, admit: async () => null, config: async () => CONFIG, book: bookFile, system, log: (l) => logs.push(l) });
    input.write('{"verb":"openPort","port":25570,"proto":"tcp"}\n');
    await done;
    expect(calls).toEqual(["allow 25570/tcp"]);
    expect(JSON.parse((await bookText())!)).toEqual({ opened: [{ port: 25570, proto: "tcp" }] });
    expect(logs).toEqual(["openPort 25570/tcp: done"]);
  });

  it("keeps its book in root's folder for it", () => {
    expect(HELPER_STATE_DIR).toBe("/var/lib/aethera/cloudnet-helper");
    expect(PORTS_FILE).toBe("ports.json");
  });
});

describe("the helper on the panel's own machine", () => {
  const HERE: CloudnetConfig = {
    ...CONFIG,
    proxyPort: 44950,
    local: { servicePorts: [44955, 45954], memoryMaxMb: 4096, proxyAddress: "172.17.0.1" },
  };

  it("opens and closes no port, runs no ufw and reads none of its rules; it still restarts CloudNet", async () => {
    const { system, calls } = recordingSystem();
    for (const verb of ["openPort", "closePort"]) {
      for (const port of [25570, 2222, 44950]) {
        const { answer } = await ask(`${JSON.stringify({ verb, port, proto: "tcp" })}\n`, { system, config: HERE });
        expect(answer, `${verb} ${port}`).toMatchObject({ ok: false, code: "FIREWALL_NOT_OURS" });
      }
    }
    expect(calls).toEqual([]);
    expect(system.existingRule).not.toHaveBeenCalled();
    expect(await bookText()).toBeNull();
    expect((await ask('{"verb":"restart"}\n', { system, config: HERE })).answer).toEqual({ ok: true, state: "restarting" });
    expect(calls).toEqual(["restart"]);
  });
});

describe("a rule an owner set in ufw by hand", () => {
  const OWNERS_25570 = '{"verb":"openPort","port":25570,"proto":"tcp"}\n';

  it("keeps the panel from opening that port: OPEN_OUTSIDE_PANEL, nothing booked, no ufw run", async () => {
    const { system, calls } = recordingSystem({}, "other");
    const { answer } = await ask(OWNERS_25570, { system });
    expect(answer).toMatchObject({ ok: false, code: "OPEN_OUTSIDE_PANEL", message: expect.stringMatching(/already open outside the panel/) });
    expect(system.existingRule).toHaveBeenCalledWith({ port: 25570, proto: "tcp" });
    expect(calls).toEqual([]);
    expect(await bookText()).toBeNull();
    // So the panel can never close it either.
    const closing = await ask('{"verb":"closePort","port":25570,"proto":"tcp"}\n', { system });
    expect(closing.answer).toMatchObject({ ok: false, code: "NOT_OPENED" });
    expect(calls).toEqual([]);
  });

  it("is never deleted by the undo of an open that failed: the open is refused before ufw runs", async () => {
    const { system, calls } = recordingSystem({ allow: true }, "other");
    expect((await ask(OWNERS_25570, { system })).answer).toMatchObject({ ok: false, code: "OPEN_OUTSIDE_PANEL" });
    expect(calls).toEqual([]);
  });

  it("takes the panel's own rule, there already, into the book without running ufw; it closes as any other", async () => {
    const { system, calls } = recordingSystem({}, "panel");
    const { answer } = await ask(OWNERS_25570, { system });
    expect(answer).toEqual({ ok: true, ports: { opened: [{ port: 25570, proto: "tcp" }], fixed: FIXED } });
    expect(calls).toEqual([]);
    expect(JSON.parse((await bookText())!)).toEqual({ opened: [{ port: 25570, proto: "tcp" }] });
    await ask('{"verb":"closePort","port":25570,"proto":"tcp"}\n', { system });
    expect(calls).toEqual(["delete 25570/tcp"]);
  });

  it("is asked about only for a port that would open: not for a reserved one, one booked already, or the proxy's", async () => {
    await ask(OWNERS_25570);
    const { system } = recordingSystem();
    for (const line of [OWNERS_25570, '{"verb":"openPort","port":25565,"proto":"tcp"}\n', '{"verb":"openPort","port":2222,"proto":"tcp"}\n']) {
      await ask(line, { system });
    }
    expect(system.existingRule).not.toHaveBeenCalled();
  });

  it("refuses the open when ufw's rules cannot be read, and runs nothing", async () => {
    const { system, calls } = recordingSystem();
    system.existingRule.mockRejectedValueOnce(new Error("ufw's rules cannot be read (EACCES)"));
    const { answer } = await ask(OWNERS_25570, { system });
    expect(answer).toMatchObject({ ok: false, code: "HOST_MESSAGE", message: expect.stringMatching(/EACCES/) });
    expect(calls).toEqual([]);
    expect(await bookText()).toBeNull();
  });
});

describe("who may ask the helper", () => {
  it("is read from systemd's instance name of the connection, <n>-<pid>-<uid>, and nothing else", () => {
    expect(peerUid("0-8614-996")).toBe(996);
    expect(peerUid("12-1-0")).toBe(0);
    for (const bad of [undefined, "", "0-8614", "0-8614-996-1", "a-b-c", "0-8614-99x", " 0-8614-996", "0-8614-996\n", "0--996", "0-1-12345678901"]) {
      expect(peerUid(bad), String(bad)).toBeNull();
    }
  });

  it("is the owner of the runner's state folder only", async () => {
    const runner = path.join(dir, "runner-state");
    await mkdir(runner);
    const owner = (await stat(runner)).uid;
    expect(await peerProblem(`0-8614-${owner}`, runner)).toBeNull();
    expect(await peerProblem(`0-8614-${owner + 1}`, runner)).toMatch(/runner's user only/);
    expect(await peerProblem(`0-8614-${owner}`, path.join(dir, "missing"))).toMatch(/cannot be read \(ENOENT\)/);
    await writeFile(path.join(dir, "a-file"), "");
    expect(await peerProblem(`0-8614-${owner}`, path.join(dir, "a-file"))).toMatch(/not a folder/);
  });

  it("is no one when the instance name is missing or not systemd's: the helper fails closed", async () => {
    const runner = path.join(dir, "runner-state");
    await mkdir(runner);
    expect(await peerProblem(undefined, runner)).toMatch(/without its connection's name/);
    expect(await peerProblem("", runner)).toMatch(/without its connection's name/);
    expect(await peerProblem("996", runner)).toMatch(/not systemd's/);
  });

  it("refuses another peer before it reads a byte, and does nothing", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk));
    const { system, calls } = recordingSystem();
    const logs: string[] = [];
    input.write('{"verb":"openPort","port":25570,"proto":"tcp"}\n');
    await runHelper({
      input,
      output,
      admit: async () => "The helper takes requests from the runner's user only",
      config: async () => CONFIG,
      book: bookFile,
      system,
      log: (line) => logs.push(line),
    });
    expect(JSON.parse(Buffer.concat(chunks).toString("utf-8"))).toEqual({
      ok: false,
      code: "REFUSED",
      message: "The helper takes requests from the runner's user only",
    });
    // The request is still there, unread.
    expect(input.readableLength).toBe(47);
    expect(calls).toEqual([]);
    expect(await bookText()).toBeNull();
    expect(logs).toEqual(["A request: REFUSED: The helper takes requests from the runner's user only"]);
  });

  it("refuses when it cannot tell who connected", async () => {
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk));
    const { system, calls } = recordingSystem();
    await runHelper({
      input: new PassThrough(),
      output,
      admit: async () => {
        throw new Error("EACCES");
      },
      config: async () => CONFIG,
      book: bookFile,
      system,
      log: () => {},
    });
    expect(JSON.parse(Buffer.concat(chunks).toString("utf-8"))).toMatchObject({ ok: false, code: "REFUSED" });
    expect(calls).toEqual([]);
  });
});

describe("the helper's port book, when helpers overlap", () => {
  const lockFile = () => `${bookFile}${LOCK_SUFFIX}`;
  const OPEN_25570 = '{"verb":"openPort","port":25570,"proto":"tcp"}\n';

  /** A HelperSystem over a stand-in of ufw's rules, that notes every call. */
  function ufwStandIn(allow: (s: PortSpec) => Promise<void> = async () => {}) {
    const rules = new Set<string>();
    const calls: string[] = [];
    const system = {
      ufwAllow: async (s: PortSpec) => {
        calls.push(`allow ${s.port}/${s.proto}`);
        await allow(s);
        rules.add(`${s.port}/${s.proto}`);
      },
      ufwDelete: async (s: PortSpec) => {
        calls.push(`delete ${s.port}/${s.proto}`);
        rules.delete(`${s.port}/${s.proto}`);
      },
      existingRule: async (s: PortSpec): Promise<RuleOwner> => (rules.has(`${s.port}/${s.proto}`) ? "panel" : "none"),
      restartCloudnet: async () => {},
      restartRunner: async () => {},
    };
    return { system, rules, calls };
  }

  async function booked(): Promise<string[]> {
    const text = await bookText();
    return text === null ? [] : (JSON.parse(text) as { opened: PortSpec[] }).opened.map((one) => `${one.port}/${one.proto}`);
  }

  it("lets one helper at a time change it: a second waits for the first, and the book and ufw agree after", async () => {
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    let began!: () => void;
    const beginning = new Promise<void>((resolve) => (began = resolve));
    const { system, rules, calls } = ufwStandIn(async (s) => {
      if (s.port !== 25570) return;
      // ufw hangs on the xtables lock, then fails: the first helper undoes its open.
      began();
      await held;
      throw new Error("ERROR: problem running iptables: Another app is currently holding the xtables lock");
    });
    const first = ask(OPEN_25570, { system });
    await beginning;
    const second = ask('{"verb":"openPort","port":25571,"proto":"tcp"}\n', { system });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The second has not touched ufw, nor the book.
    expect(calls).toEqual(["allow 25570/tcp"]);
    expect(await booked()).toEqual(["25570/tcp"]);
    letGo();
    expect((await first).answer).toMatchObject({ ok: false, code: "HOST_MESSAGE" });
    expect((await second).answer).toMatchObject({ ok: true });
    expect(calls).toEqual(["allow 25570/tcp", "delete 25570/tcp", "allow 25571/tcp"]);
    expect(await booked()).toEqual([...rules]);
    expect(await booked()).toEqual(["25571/tcp"]);
  });

  it("is held by one at a time, and refused to none, when many want it at once", async () => {
    await mkdir(path.dirname(lockFile()), { recursive: true });
    let inside = 0;
    let most = 0;
    const take = async () => {
      for (let i = 0; i < 25; i++) {
        const letGo = await takeLock(lockFile(), { waitMs: 60_000, staleMs: 120_000, pollMs: 1 });
        most = Math.max(most, ++inside);
        await Promise.resolve();
        inside--;
        await letGo();
      }
    };
    await Promise.all([take(), take(), take(), take()]);
    expect(most).toBe(1);
  }, 90_000);

  it("drops only its own port when it undoes an open: a port booked meanwhile stays", async () => {
    const { system } = ufwStandIn(async () => {
      // Another writer, in the moment ufw runs.
      await writeBook({ opened: [{ port: 25570, proto: "tcp" }, { port: 25571, proto: "tcp" }] });
      throw new Error("ERROR: Could not load logging rules");
    });
    expect((await ask(OPEN_25570, { system })).answer).toMatchObject({ ok: false, code: "HOST_MESSAGE" });
    expect(await booked()).toEqual(["25571/tcp"]);
  });

  it("drops only its own port when it closes one: a port booked meanwhile stays", async () => {
    await ask(OPEN_25570);
    const { system } = ufwStandIn();
    system.ufwDelete = async () => {
      await writeBook({ opened: [{ port: 25570, proto: "tcp" }, { port: 25572, proto: "udp" }] });
    };
    const { answer } = await ask('{"verb":"closePort","port":25570,"proto":"tcp"}\n', { system });
    expect(answer).toEqual({ ok: true, ports: { opened: [{ port: 25572, proto: "udp" }], fixed: FIXED } });
    expect(await booked()).toEqual(["25572/udp"]);
  });

  it("changes nothing, and leaves the holder's lock, when another helper holds it past the wait", async () => {
    await mkdir(path.dirname(bookFile), { recursive: true });
    // This process is alive: a holder at work.
    await writeFile(lockFile(), `${process.pid}\n`, { mode: 0o600 });
    const { system, calls } = recordingSystem();
    const started = Date.now();
    const { answer } = await ask(OPEN_25570, { system, lockWaitMs: 300 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(answer).toMatchObject({ ok: false, code: "HOST_MESSAGE", message: expect.stringMatching(/try again/) });
    expect(calls).toEqual([]);
    expect(await bookText()).toBeNull();
    expect(await readFile(lockFile(), "utf-8")).toBe(`${process.pid}\n`);
  });

  it("takes over a lock its holder left behind: one of a process that is gone, or one older than a helper runs", async () => {
    await mkdir(path.dirname(bookFile), { recursive: true });
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(lockFile(), `${gone}\n`, { mode: 0o600 });
    expect((await ask(OPEN_25570)).answer).toMatchObject({ ok: true });

    await writeFile(lockFile(), `${process.pid}\n`, { mode: 0o600 });
    const old = (Date.now() - HELPER_RUNTIME_MAX_MS - 5000) / 1000;
    await utimes(lockFile(), old, old);
    expect((await ask('{"verb":"openPort","port":25571,"proto":"tcp"}\n', { lockWaitMs: 300 })).answer).toMatchObject({ ok: true });
    expect(await booked()).toEqual(["25570/tcp", "25571/tcp"]);
    await expect(stat(lockFile())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lets exactly one of two helpers take over a stale lock both found: the other waits, and the winner's lock stays whole", async () => {
    // The socket lets two helpers run at once (MaxConnections=2): the lock alone keeps them apart.
    await mkdir(path.dirname(bookFile), { recursive: true });
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(lockFile(), `${gone}\n`, { mode: 0o600 });
    // Both judge the lock stale; the first takes it over and holds it; only then does the second go on.
    let secondJudged!: () => void;
    const bothJudged = new Promise<void>((resolve) => (secondJudged = resolve));
    let firstTook!: () => void;
    const firstHolds = new Promise<void>((resolve) => (firstTook = resolve));
    const o = { waitMs: 300, staleMs: HELPER_RUNTIME_MAX_MS, pollMs: 20 };
    const first = takeLock(lockFile(), { ...o, beforeTakeover: () => bothJudged });
    const second = takeLock(lockFile(), {
      ...o,
      beforeTakeover: async () => {
        secondJudged();
        await firstHolds;
      },
    });
    const release = await first;
    const held = await stat(lockFile());
    firstTook();
    await expect(second).rejects.toThrow(/try again in a minute/);
    // The first's lock, the same file, with its pid; nothing left beside it.
    expect((await stat(lockFile())).ino).toBe(held.ino);
    expect(await readFile(lockFile(), "utf-8")).toBe(`${process.pid}\n`);
    expect((await readdir(path.dirname(bookFile))).filter((name) => name.includes(LOCK_SUFFIX))).toEqual([path.basename(lockFile())]);
    await release();
    await expect(stat(lockFile())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("puts a live lock back when the moved one cannot be judged: it never stays aside while its holder works", async () => {
    // A symlink is refused by O_NOFOLLOW (as an EMFILE or EIO would fail the read): only on Linux.
    if (!linux) return;
    await mkdir(path.dirname(bookFile), { recursive: true });
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(lockFile(), `${gone}\n`, { mode: 0o600 });
    const live = path.join(dir, "live-lock");
    await writeFile(live, `${process.pid}\n`, { mode: 0o600 });
    const o = { waitMs: 300, staleMs: HELPER_RUNTIME_MAX_MS, pollMs: 20 };
    await expect(
      takeLock(lockFile(), {
        ...o,
        // Judged stale; then, before it is moved aside, it becomes one that cannot be read.
        beforeTakeover: async () => {
          await rm(lockFile());
          await symlink(live, lockFile());
        },
      }),
    ).rejects.toThrow(/cannot be read/);
    // Back under its own name, nothing left beside it.
    expect((await lstat(lockFile())).isSymbolicLink()).toBe(true);
    expect((await readdir(path.dirname(bookFile))).filter((name) => name.includes(LOCK_SUFFIX))).toEqual([path.basename(lockFile())]);
  });

  it("puts a held lock back with link, not rename: a lock made meanwhile stays whole and the taker says it changed hands", async () => {
    await mkdir(path.dirname(bookFile), { recursive: true });
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(lockFile(), `${gone}\n`, { mode: 0o600 });
    const o = { waitMs: 300, staleMs: HELPER_RUNTIME_MAX_MS, pollMs: 20 };
    await expect(
      takeLock(lockFile(), {
        ...o,
        // Judged stale; by the time it is moved, its holder is another, live one ...
        beforeTakeover: async () => {
          await writeFile(lockFile(), `${process.pid}\n`, { mode: 0o600 });
        },
        // ... and between the second judgment and the put-back a third makes a lock.
        beforePutBack: async () => {
          await writeFile(lockFile(), "424242\n", { mode: 0o600 });
        },
      }),
    ).rejects.toThrow(/changed hands/);
    expect(await readFile(lockFile(), "utf-8")).toBe("424242\n");
  });

  it("holds its lock (0600, its pid) while it changes the book, and lets go after, also after a failure", async () => {
    const seen: { text: string; mode: number }[] = [];
    const { system } = ufwStandIn(async () => {
      seen.push({ text: await readFile(lockFile(), "utf-8"), mode: (await stat(lockFile())).mode & 0o777 });
    });
    expect((await ask(OPEN_25570, { system })).answer).toMatchObject({ ok: true });
    await expect(stat(lockFile())).rejects.toMatchObject({ code: "ENOENT" });
    expect(seen).toHaveLength(1);
    expect(seen[0].text).toBe(`${process.pid}\n`);
    if (linux) expect(seen[0].mode).toBe(0o600);

    const failing = recordingSystem({ allow: true });
    expect((await ask('{"verb":"openPort","port":25571,"proto":"tcp"}\n', { system: failing.system })).answer).toMatchObject({ ok: false });
    await expect(stat(lockFile())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("is changed under its lock only", async () => {
    const book = await PortBook.load(bookFile);
    await expect(book.open({ port: 25570, proto: "tcp" }, CONFIG, recordingSystem().system)).rejects.toThrow(/lock/);
    await expect(book.close({ port: 25570, proto: "tcp" }, CONFIG, recordingSystem().system)).rejects.toThrow(/lock/);
  });

  it(`runs at most ${90} s, then ends itself: the read, the lock's wait and two ufw runs fit, with time to spare`, () => {
    expect(HELPER_RUNTIME_MAX_MS).toBe(90_000);
    expect(BOOK_LOCK_WAIT_MS).toBe(10_000);
    expect(PROGRAM_TIMEOUT_MS).toBe(30_000);
    expect(HELPER_READ_TIMEOUT_MS + BOOK_LOCK_WAIT_MS + 2 * PROGRAM_TIMEOUT_MS + 10_000).toBeLessThanOrEqual(HELPER_RUNTIME_MAX_MS);
  });
});

async function writeBook(content: unknown): Promise<void> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(bookFile), { recursive: true });
  await writeFile(bookFile, typeof content === "string" ? content : JSON.stringify(content), { mode: 0o600 });
}

describe("the helper's system calls", () => {
  it("run ufw and systemctl by absolute path with a fixed argv, no shell, a timeout and a plain environment", async () => {
    const system = realSystem();
    await system.ufwAllow({ port: 25570, proto: "tcp" });
    await system.ufwDelete({ port: 24454, proto: "udp" });
    await system.restartCloudnet();
    expect(exec.calls.map(({ file, args }) => [file, args])).toEqual([
      ["/usr/sbin/ufw", ["allow", "25570/tcp", "comment", "aethera-port"]],
      ["/usr/sbin/ufw", ["delete", "allow", "24454/udp"]],
      ["/usr/bin/systemctl", ["restart", "--no-block", "cloudnet.service"]],
    ]);
    for (const { options } of exec.calls) {
      expect(options).not.toHaveProperty("shell");
      expect(options.timeout).toBe(30_000);
      expect(options.env).toEqual({ PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" });
    }
  });

  it("stop CloudNet for an update of it through systemd, which then leaves it stopped, and wait longer than its unit may take", async () => {
    const system = cloudnetUpdateSystem("/opt/cloudnet");
    await system.stopCloudnet();
    await system.startCloudnet();
    await syncDisk("/opt/cloudnet");
    expect(exec.calls.map(({ file, args }) => [file, args])).toEqual([
      ["/usr/bin/systemctl", ["stop", "cloudnet.service"]],
      ["/usr/bin/systemctl", ["start", "cloudnet.service"]],
      ["/usr/bin/sync", ["-f", "/opt/cloudnet"]],
    ]);
    expect(exec.calls[0].options.timeout).toBeGreaterThan(install.CLOUDNET_STOP_SECONDS * 1000);
    // What an update gives an installed CloudNet is what an install gives a new one.
    expect(SERVICE_STOP_SECONDS).toBe(install.SERVICE_STOP_SECONDS);
  });

  it("read whose a rule is from ufw's own rule files, IPv4 and IPv6", () => {
    expect(UFW_RULE_FILES).toEqual(["/etc/ufw/user.rules", "/etc/ufw/user6.rules"]);
    const ours = (port: string, proto: string, any: string) =>
      `### tuple ### allow ${proto} ${port} ${any} any ${any} in comment=${Buffer.from("aethera-port").toString("hex")}`;
    const v4 = (line: string) => `${line}\n-A ufw-user-input -p tcp --dport 1 -j ACCEPT\n`;
    const spec = { port: 25570, proto: "tcp" } as const;
    // Rules ufw keeps apart from `allow 25570/tcp`: neither command touches them.
    const apart = [
      "### tuple ### allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 in",
      "### tuple ### allow udp 25570 0.0.0.0/0 any 0.0.0.0/0 in",
      "### tuple ### allow tcp 25571 0.0.0.0/0 any 0.0.0.0/0 in",
      "### tuple ### allow any 25570 0.0.0.0/0 any 0.0.0.0/0 in",
      "### tuple ### allow tcp 25560:25580 0.0.0.0/0 any 0.0.0.0/0 in",
      "### tuple ### allow tcp 25570 0.0.0.0/0 any 10.0.0.1 in",
      "### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 in_eth0",
      "### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 Minecraft - in",
      "### tuple ### route:allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 in",
    ];
    expect(ruleOwner(spec, [apart.join("\n")])).toBe("none");
    expect(ruleOwner(spec, [])).toBe("none");
    expect(ruleOwner(spec, [v4(ours("25570", "tcp", "0.0.0.0/0")), ours("25570", "tcp", "::/0")])).toBe("panel");
    expect(ruleOwner(spec, [v4(ours("25570", "tcp", "0.0.0.0/0"))])).toBe("panel");
    // Another's: no comment, another comment, another action, a log, or one of two protocols' rules.
    for (const line of [
      "### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 in",
      `### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 in comment=${Buffer.from("the owner").toString("hex")}`,
      ours("25570", "tcp", "0.0.0.0/0").replace("allow", "deny"),
      ours("25570", "tcp", "0.0.0.0/0").replace("allow", "limit"),
      ours("25570", "tcp", "0.0.0.0/0").replace("allow", "allow_log"),
    ]) {
      expect(ruleOwner(spec, [line]), line).toBe("other");
    }
    expect(ruleOwner(spec, [ours("25570", "tcp", "0.0.0.0/0"), "### tuple ### allow tcp 25570 ::/0 any ::/0 in"])).toBe("other");
    expect(() => ruleOwner({ port: "25570" as never, proto: "tcp" }, [])).toThrow();
  });

  it("know an app's rule, and throw on a rule in any form they do not know, rather than call the port free", () => {
    const spec = { port: 25570, proto: "tcp" } as const;
    for (const app of [
      "### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 Minecraft - in",
      "### tuple ### allow any 22 0.0.0.0/0 any 0.0.0.0/0 OpenSSH - in",
      "### tuple ### allow tcp 25570 ::/0 any ::/0 Minecraft%20Server - in_eth0 comment=6f776e6572",
    ]) {
      expect(ruleOwner(spec, [app]), app).toBe("none");
    }
    for (const unknown of [
      // Old ufw's form without a direction, one field too many, one more after the comment, an upper-case comment.
      "### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0",
      "### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 in extra",
      "### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 in comment=616574686572612d706f7274 priority=1",
      "### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 in comment=616574686572612D706F7274",
      "### tuple ###allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 in",
      // No app in either field: not the app form.
      "### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 - - in",
    ]) {
      expect(() => ruleOwner(spec, [`*filter\n${unknown}\n`]), unknown).toThrow("ufw's rules hold a rule in a form the helper does not know");
    }
  });

  it("refuse the open over a rule file with a rule in a form they do not know: nothing booked, no ufw run", async () => {
    const v4 = path.join(dir, "user.rules");
    await writeFile(v4, "*filter\n### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 in v2-field\nCOMMIT\n");
    const { answer } = await ask('{"verb":"openPort","port":25571,"proto":"tcp"}\n', { system: realSystem({ ruleFiles: [v4] }) });
    expect(answer).toMatchObject({ ok: false, code: "HOST_MESSAGE", message: expect.stringMatching(/form the helper does not know/) });
    expect(exec.calls).toEqual([]);
    expect(await bookText()).toBeNull();
  });

  it("read ufw's rule files as they are, skip one that is not there, and fail on one they cannot read", async () => {
    const v4 = path.join(dir, "user.rules");
    const v6 = path.join(dir, "user6.rules");
    await writeFile(v4, "*filter\n### tuple ### allow tcp 25570 0.0.0.0/0 any 0.0.0.0/0 in\nCOMMIT\n");
    expect(await realSystem({ ruleFiles: [v4, v6] }).existingRule({ port: 25570, proto: "tcp" })).toBe("other");
    expect(await realSystem({ ruleFiles: [v4, v6] }).existingRule({ port: 25571, proto: "tcp" })).toBe("none");
    await mkdir(v6);
    await expect(realSystem({ ruleFiles: [v4, v6] }).existingRule({ port: 25571, proto: "tcp" })).rejects.toThrow(/ufw's rules cannot be read/);
    expect(exec.calls).toEqual([]);
  });

  it("refuse a port or protocol that is not one, before anything runs", async () => {
    const system = realSystem();
    for (const spec of [
      { port: 0, proto: "tcp" },
      { port: 65536, proto: "tcp" },
      { port: 1.5, proto: "tcp" },
      { port: "25570; reboot", proto: "tcp" },
      { port: 25570, proto: "tcp comment x" },
    ]) {
      await expect(system.ufwAllow(spec as never)).rejects.toThrow();
      await expect(system.ufwDelete(spec as never)).rejects.toThrow();
    }
    expect(exec.calls).toEqual([]);
  });

  it("capture what ufw prints and name it in a failure, so the helper's one line stays its only output", async () => {
    const { execFile } = await import("node:child_process");
    vi.mocked(execFile).mockImplementationOnce(((_f: string, _a: string[], _o: unknown, done: (...a: unknown[]) => void) => {
      queueMicrotask(() => done(Object.assign(new Error("Command failed"), { code: 1 }), "", "ERROR: Bad port\n"));
      return {};
    }) as never);
    const writes = vi.spyOn(process.stdout, "write");
    await expect(realSystem().ufwAllow({ port: 25570, proto: "tcp" })).rejects.toThrow(/ERROR: Bad port/);
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });
});

describe("the helper client", () => {
  it("names the helper's socket", () => {
    expect(HELPER_SOCKET).toBe("/run/aethera-cloudnet-helper.sock");
  });

  it.runIf(linux)("asks over the socket and reads the helper's one line", async () => {
    const socketPath = path.join(dir, "helper.sock");
    const { system, calls } = recordingSystem();
    const server = net.createServer((socket) => {
      void runHelper({
        input: socket,
        output: socket,
        admit: async () => null,
        config: async () => CONFIG,
        book: bookFile,
        system,
        log: () => {},
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      expect((await askHelper({ verb: "openPort", port: 25570, proto: "tcp" }, { socketPath })).answer).toEqual({
        ok: true,
        ports: { opened: [{ port: 25570, proto: "tcp" }], fixed: FIXED },
      });
      expect((await askHelper({ verb: "openPort", port: 2222, proto: "tcp" }, { socketPath })).answer).toMatchObject({
        ok: false,
        code: "RESERVED_PORT",
      });
      expect(calls).toEqual(["allow 25570/tcp"]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.runIf(linux)("tries again twice, a second apart, when nothing listens, then gives HELPER_UNREACHABLE", async () => {
    const socketPath = path.join(dir, "missing.sock");
    const started = Date.now();
    const { answer } = await askHelper({ verb: "ports" }, { socketPath });
    const took = Date.now() - started;
    expect(answer).toMatchObject({ ok: false, code: "HELPER_UNREACHABLE" });
    expect(took).toBeGreaterThanOrEqual(1900);
    expect(took).toBeLessThan(5000);
  });

  it.runIf(linux)("tries again on a refused connection, and reaches a helper that came up meanwhile", async () => {
    const { spawn } = await import("node:child_process");
    const socketPath = path.join(dir, "stale.sock");
    // A socket file nobody listens on any more: connecting is refused (ECONNREFUSED).
    const child = spawn(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => { console.log("up"); setInterval(() => {}, 1000); })`,
    ]);
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    const refused = await new Promise<string>((resolve) => {
      const s = net.createConnection(socketPath);
      s.once("error", (err: NodeJS.ErrnoException) => resolve(String(err.code)));
      s.once("connect", () => resolve("connected"));
    });
    expect(refused).toBe("ECONNREFUSED");

    const asked = askHelper({ verb: "ports" }, { socketPath });
    // The helper comes up after the first attempt was refused.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(socketPath, { force: true });
    const server = net.createServer((socket) => {
      void runHelper({
        input: socket,
        output: socket,
        admit: async () => null,
        config: async () => CONFIG,
        book: bookFile,
        system: recordingSystem().system,
        log: () => {},
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      expect((await asked).answer).toEqual({ ok: true, ports: { opened: [], fixed: FIXED } });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.runIf(linux)("gives HELPER_UNREACHABLE when the helper does not answer in time, and does not ask again", async () => {
    const socketPath = path.join(dir, "silent.sock");
    let connections = 0;
    const server = net.createServer(() => {
      connections++;
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const { answer, closed } = await askHelper({ verb: "ports" }, { socketPath, timeoutMs: 300, holdMaxMs: 100 });
      expect(answer).toMatchObject({ ok: false, code: "HELPER_UNREACHABLE" });
      expect(connections).toBe(1);
      await closed;
    } finally {
      server.close();
    }
  });

  it.runIf(linux)("keeps the connection after it stopped waiting, until the helper closes it", async () => {
    const socketPath = path.join(dir, "slow.sock");
    let peer: net.Socket | undefined;
    const server = net.createServer((socket) => {
      peer = socket;
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const call = await askHelper({ verb: "ports" }, { socketPath, timeoutMs: 200 });
      expect(call.answer).toMatchObject({ ok: false, code: "HELPER_UNREACHABLE" });
      let closed = false;
      void call.closed.then(() => (closed = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      // The helper is still at work, on its connection.
      expect(closed).toBe(false);
      expect(peer?.destroyed).toBe(false);
      peer!.end();
      await call.closed;
    } finally {
      server.close();
    }
  });

  it.runIf(linux)("lets go of a connection the helper keeps, after holdMaxMs at the latest", async () => {
    const socketPath = path.join(dir, "stuck.sock");
    let gone!: () => void;
    const peerClosed = new Promise<void>((resolve) => (gone = resolve));
    // Reads what it is sent (as the helper does), so it sees the runner hang up.
    const server = net.createServer((socket) => socket.resume().on("close", () => gone()));
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const call = await askHelper({ verb: "ports" }, { socketPath, timeoutMs: 200, holdMaxMs: 400 });
      const after = Date.now();
      await call.closed;
      expect(Date.now() - after).toBeGreaterThanOrEqual(350);
      await peerClosed;
    } finally {
      server.close();
    }
  });

  it.runIf(linux)("is done with the connection as soon as the helper answered", async () => {
    const socketPath = path.join(dir, "quick.sock");
    const server = net.createServer((socket) => socket.write('{"ok":true,"state":"restarting"}\n'));
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const call = await askHelper({ verb: "restart" }, { socketPath });
      expect(call.answer).toEqual({ ok: true, state: "restarting" });
      const after = Date.now();
      await call.closed;
      expect(Date.now() - after).toBeLessThan(200);
    } finally {
      server.close();
    }
  });

  it.runIf(linux)("gives HELPER_UNREACHABLE for an answer that is not the helper's", async () => {
    const socketPath = path.join(dir, "other.sock");
    const server = net.createServer((socket) => socket.end('{"ok":true,"shell":"/bin/sh"}\n'));
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      expect((await askHelper({ verb: "ports" }, { socketPath })).answer).toMatchObject({ ok: false, code: "HELPER_UNREACHABLE" });
    } finally {
      server.close();
    }
  });

  it.runIf(linux)("finds the socket in AETHERA_CLOUDNET_HELPER_SOCKET (for tests)", async () => {
    const socketPath = path.join(dir, "env.sock");
    const server = net.createServer((socket) => socket.end('{"ok":true,"state":"restarting"}\n'));
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    process.env.AETHERA_CLOUDNET_HELPER_SOCKET = socketPath;
    try {
      expect((await askHelper({ verb: "restart" })).answer).toEqual({ ok: true, state: "restarting" });
    } finally {
      delete process.env.AETHERA_CLOUDNET_HELPER_SOCKET;
      server.close();
    }
  });
});
