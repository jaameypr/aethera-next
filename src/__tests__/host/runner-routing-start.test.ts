import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { generateKeyPair } from "@/host/protocol/keys";
import { runRunner } from "@/host/runner/runner";
import { saveState, storeKey } from "@/host/runner/state";
import type { Host } from "@/host/types";

// The runner starts the hostname routing of its host (the kept wish, the
// router, the routes file) once, before its first request to the panel, so
// routed servers answer after a reboot while the panel is away; a start that
// fails is logged and the runner connects all the same. Without Docker: the
// routing is a stand-in, and the panel a fetch that fails.

const HOST = { containers: { watchEvents: async () => ({ stop() {} }) } } as unknown as Host;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "runner-routing-"));
  await saveState(dir, {
    nodeId: "65f0000000000000000000c1",
    nodeName: "node-a",
    panelUrl: "https://panel.test",
    panelPublicKey: generateKeyPair().publicKey,
    panelId: "panel",
    highestGeneration: 1,
    enrolledAt: new Date(0).toISOString(),
  });
  await storeKey(dir, generateKeyPair().privateKeyPem);
});

afterEach(() => rm(dir, { recursive: true, force: true }));

/** Runs the runner until its first request to the panel (which fails, and stops it): what happened, in order. */
async function untilFirstRequest(start: () => Promise<void>, firewallStart?: () => Promise<void>) {
  const seen: string[] = [];
  const logs: string[] = [];
  const stop = new AbortController();
  const panel: typeof fetch = async (input) => {
    seen.push(`request ${new URL(String(input)).pathname}`);
    stop.abort();
    throw new TypeError("fetch failed");
  };
  await runRunner({
    stateDir: dir,
    host: HOST,
    fetch: panel,
    signal: stop.signal,
    timing: { backoffMinMs: 10, backoffMaxMs: 20, stopWaitMs: 100 },
    log: (line) => logs.push(line),
    bootId: async () => null,
    routing: {
      start: async () => {
        seen.push("routing.start");
        await start();
        seen.push("routing started");
      },
    },
    ...(firewallStart
      ? {
          firewall: {
            start: async () => {
              seen.push("firewall.start");
              await firewallStart();
              seen.push("firewall started");
            },
          },
        }
      : {}),
  });
  return { seen, logs };
}

describe("the runner and its host's routing", () => {
  it("starts the routing once and waits for it before its first request to the panel", async () => {
    const { seen } = await untilFirstRequest(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(seen[0]).toBe("routing.start");
    expect(seen[1]).toBe("routing started");
    expect(seen[2]).toMatch(/^request \/api\/runner\//);
    expect(seen.filter((one) => one === "routing.start")).toHaveLength(1);
  });

  it("logs a start that fails, and connects all the same", async () => {
    const { seen, logs } = await untilFirstRequest(async () => {
      throw new Error("Docker does not answer");
    });
    expect(seen[0]).toBe("routing.start");
    expect(seen.some((one) => one.startsWith("request /api/runner/"))).toBe(true);
    expect(logs).toContain("Routing could not start: Docker does not answer");
  });

  it("starts the firewall's list after routing, and logs a failed start and connects all the same", async () => {
    const started = await untilFirstRequest(
      () => new Promise((resolve) => setTimeout(resolve, 20)),
      () => new Promise((resolve) => setTimeout(resolve, 20)),
    );
    expect(started.seen.slice(0, 4)).toEqual(["routing.start", "routing started", "firewall.start", "firewall started"]);
    expect(started.seen[4]).toMatch(/^request \/api\/runner\//);
    expect(started.seen.filter((one) => one === "firewall.start")).toHaveLength(1);

    // A failed routing does not keep the firewall's list from starting.
    const failed = await untilFirstRequest(
      async () => {
        throw new Error("Docker does not answer");
      },
      async () => {
        throw new Error("/data/.aethera-firewall is not a plain folder");
      },
    );
    expect(failed.seen.slice(0, 2)).toEqual(["routing.start", "firewall.start"]);
    expect(failed.seen.some((one) => one.startsWith("request /api/runner/"))).toBe(true);
    expect(failed.logs).toContain("Firewall ports could not start: /data/.aethera-firewall is not a plain folder");
  });
});
