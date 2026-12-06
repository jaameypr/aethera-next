import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";

// `aethera-runner point <url>`: the owner points a node to the panel's new
// address by hand, on the node. The command writes the address whole into the
// runner's state folder; the running runner tries it at its next connection
// attempt, and removes it once taken.

const events: string[] = [];

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const name = (p: unknown) => path.basename(String(p));
  return {
    ...fs,
    open: async (p: Parameters<typeof fs.open>[0], ...rest: unknown[]) => {
      const handle = await (fs.open as (...args: unknown[]) => ReturnType<typeof fs.open>)(p, ...rest);
      events.push(`open ${name(p)}`);
      const sync = handle.sync.bind(handle);
      const close = handle.close.bind(handle);
      handle.sync = async () => {
        await sync();
        events.push(`sync ${name(p)}`);
      };
      handle.close = async () => {
        await close();
        events.push(`close ${name(p)}`);
      };
      return handle;
    },
    rename: async (from: string, to: string) => {
      await fs.rename(from, to);
      events.push(`rename ${name(from)} ${name(to)}`);
    },
  };
});

const { main } = await import("@/host/runner/main");
const { saveState } = await import("@/host/runner/state");
const { generateKeyPair } = await import("@/host/protocol/keys");

const PANEL = "https://panel.test";

let dir: string;
let printed: string[];
let errors: string[];
const before = process.env.AETHERA_RUNNER_STATE;

beforeEach(async () => {
  events.length = 0;
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-point-"));
  process.env.AETHERA_RUNNER_STATE = dir;
  printed = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void printed.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.join(" ")));
  await saveState(dir, {
    nodeId: "65f0000000000000000000a1",
    nodeName: "n",
    panelUrl: PANEL,
    panelPublicKey: generateKeyPair().publicKey,
    panelId: "x",
    highestGeneration: 1,
    enrolledAt: new Date(0).toISOString(),
  });
  events.length = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (before === undefined) delete process.env.AETHERA_RUNNER_STATE;
  else process.env.AETHERA_RUNNER_STATE = before;
  await rm(dir, { recursive: true, force: true });
});

const pointed = async () => JSON.parse(await readFile(path.join(dir, "point.json"), "utf-8")) as unknown;
const exists = async (name: string) => (await readdir(dir)).includes(name);

describe("aethera-runner point", () => {
  it("writes the address whole, readable by the runner only, and says when it is tried", async () => {
    expect(await main(["point", "https://new.panel.test/"])).toBe(0);
    expect(await pointed()).toEqual({ url: "https://new.panel.test" });

    const tmp = events.find((e) => e.startsWith("open point.json."))!.slice("open ".length);
    const at = (event: string) => events.indexOf(event);
    expect(tmp).toMatch(/\.tmp$/);
    expect(at(`sync ${tmp}`)).toBeGreaterThan(-1);
    expect(at(`sync ${tmp}`)).toBeLessThan(at(`close ${tmp}`));
    expect(at(`close ${tmp}`)).toBeLessThan(at(`rename ${tmp} point.json`));
    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    if (process.platform !== "win32") {
      expect((await stat(path.join(dir, "point.json"))).mode & 0o777).toBe(0o600);
    }

    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain("https://new.panel.test");
    expect(printed[0]).toMatch(/next connection attempt/i);
    expect(printed[0]).toMatch(/within a minute/i);
  });

  it("takes the panel's address in its own Docker network", async () => {
    expect(await main(["point", "http://aethera-app:3000"])).toBe(0);
    expect(await pointed()).toEqual({ url: "http://aethera-app:3000" });
  });

  it("replaces an address pointed to before", async () => {
    expect(await main(["point", "https://one.panel.test"])).toBe(0);
    expect(await main(["point", "https://two.panel.test"])).toBe(0);
    expect(await pointed()).toEqual({ url: "https://two.panel.test" });
  });

  it.each([
    "http://new.panel.test",
    "http://aethera-app:3001",
    "http://aethera-app:3000/x",
    "http://other:3000",
    "https://user:secret@new.panel.test",
    "not an address",
  ])("refuses %s, and writes nothing", async (url) => {
    await expect(main(["point", url])).rejects.toThrow(/https|address/i);
    expect(await exists("point.json")).toBe(false);
    expect(events.filter((e) => e.includes("point.json"))).toEqual([]);
  });

  it("needs an address, and nothing after it", async () => {
    await expect(main(["point"])).rejects.toThrow(/point needs/i);
    await expect(main(["point", "https://a.test", "https://b.test"])).rejects.toThrow(/point needs/i);
    expect(await exists("point.json")).toBe(false);
  });

  it("needs a runner that is enrolled", async () => {
    await rm(path.join(dir, "state.json"));
    await expect(main(["point", "https://new.panel.test"])).rejects.toThrow(/not enrolled/i);
    expect(await exists("point.json")).toBe(false);
  });

  it("is named in the usage line", async () => {
    expect(await main(["nonsense"])).toBe(2);
    expect(errors.join("\n")).toMatch(/point <url>/);
  });
});
