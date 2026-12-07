import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

// The runner's state file survives a power loss: the new state is on disk
// before it takes the old one's place, and so is the folder's entry for it.

const events: string[] = [];
/** How many renames are refused next, as Windows does while another process has the file open. */
let refusals = 0;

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
      if (refusals > 0) {
        refusals--;
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM" });
      }
      await fs.rename(from, to);
      events.push(`rename ${name(from)} ${name(to)}`);
    },
  };
});

const { loadState, saveState } = await import("@/host/runner/state");

const STATE = {
  nodeId: "65f0000000000000000000a1",
  nodeName: "n",
  panelUrl: "https://panel.example.com",
  panelPublicKey: "A".repeat(43),
  panelId: "x",
  highestGeneration: 1,
  enrolledAt: new Date(0).toISOString(),
  lastOrder: { generation: 1, id: 7 },
};

let dir: string;
beforeEach(async () => {
  events.length = 0;
  refusals = 0;
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-state-"));
});
const PLATFORM = process.platform;
const onPlatform = (platform: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: platform, configurable: true });
afterEach(async () => {
  onPlatform(PLATFORM);
  await rm(dir, { recursive: true, force: true });
});

describe("the runner's state file", () => {
  it("is synced to disk before it replaces the old one, and the folder after", async () => {
    await saveState(dir, STATE);
    const tmp = events.find((e) => e.startsWith("open state.json."))!.slice("open ".length);
    const at = (event: string) => events.indexOf(event);

    expect(at(`sync ${tmp}`)).toBeGreaterThan(-1);
    expect(at(`sync ${tmp}`)).toBeLessThan(at(`close ${tmp}`));
    expect(at(`close ${tmp}`)).toBeLessThan(at(`rename ${tmp} state.json`));
    // The folder is opened to sync its entry; on a system that cannot sync a folder, that is left out.
    const folder = path.basename(dir);
    expect(at(`open ${folder}`)).toBeGreaterThan(at(`rename ${tmp} state.json`));
    if (process.platform === "linux") expect(at(`sync ${folder}`)).toBeGreaterThan(at(`open ${folder}`));
    expect(await loadState(dir)).toEqual(STATE);
  });

  it("on Windows, replaces the old one once a reader lets go of it", async () => {
    onPlatform("win32");
    refusals = 2;
    await saveState(dir, STATE);
    expect(await loadState(dir)).toEqual(STATE);
  });

  it("elsewhere, does not wait when the old one cannot be replaced", async () => {
    onPlatform("linux");
    refusals = 1;
    await expect(saveState(dir, STATE)).rejects.toThrow(/EPERM/);
  });
});
