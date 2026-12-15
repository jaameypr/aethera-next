import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { generateKeyPair, signBytes } from "@/host/protocol/keys";
import { signOrder, statement, type NodeRole } from "@/host/protocol/messages";
import { OrderHandler, type RoleHandlers } from "@/host/runner/order-handler";
import { OrderHandler as ServersOrderHandler } from "@/host/runner/orders";
import { createHandlers } from "@/host/runner/handlers";
import { runChannel } from "@/host/runner/channel";
import { runRunner } from "@/host/runner/runner";
import { enroll } from "@/host/runner/enroll";
import { loadState, saveState, StateStore, type RunnerState } from "@/host/runner/state";
import type { Host } from "@/host/types";
import { importDetails } from "./imports";

// A runner has one role. Its order handler refuses an order of the other
// role with WRONG_ROLE, after the envelope, generation, session and replay
// checks and before any handler runs, and notes it like an order it carried
// out. The connection to the panel (channel.ts) knows no role and nothing of
// Docker: a CloudNet runner is built from it without the servers code.

const NODE = "65f0000000000000000000b1";
const SESSION = "session-1";
const panel = generateKeyPair();

let dir: string;
let nextId = 1;

const STATE: RunnerState = {
  nodeId: NODE,
  nodeName: "n",
  panelUrl: "https://panel.test",
  panelPublicKey: panel.publicKey,
  panelId: "x",
  highestGeneration: 1,
  enrolledAt: new Date(0).toISOString(),
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-roles-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function storeFor(state: RunnerState = STATE): Promise<StateStore> {
  await saveState(dir, state);
  return new StateStore(dir, state);
}

async function handlerFor(role: NodeRole, handlers: RoleHandlers, store?: StateStore): Promise<OrderHandler> {
  return new OrderHandler({
    nodeId: NODE,
    panelPublicKey: panel.publicKey,
    store: store ?? (await storeFor()),
    ownSession: (id) => id === SESSION,
    role,
    handlers,
  });
}

function signedOrder(type: string, args: unknown, options: { id?: number; session?: string } = {}) {
  return signOrder(panel.privateKeyPem, {
    id: options.id ?? nextId++,
    type,
    args,
    nodeId: NODE,
    generation: 1,
    issuedAt: Date.now(),
    session: options.session ?? SESSION,
  });
}

/** A host whose every call is noted, and does nothing. */
function fakeHostDeps(calls: string[] = []): { host: Host; calls: string[] } {
  const host = new Proxy(
    {},
    {
      get: (_root, part) =>
        new Proxy(
          {},
          {
            get: (_part, fn) => (...args: unknown[]) => {
              calls.push(`${String(part)}.${String(fn)}`);
              void args;
              return Promise.resolve(undefined);
            },
          },
        ),
    },
  ) as Host;
  return { host, calls };
}

describe("a CloudNet runner's order handler", () => {
  it("refuses a servers order without calling anything", async () => {
    const called = vi.fn();
    const h = await handlerFor("cloudnet", { "cloudnet.ports": called });
    const answer = await h.handle(signedOrder("containers.deploy", {}));
    expect(answer).toMatchObject({ ok: false, error: { code: "WRONG_ROLE" } });
    expect(called).not.toHaveBeenCalled();
  });

  it("refuses a servers order even when it was handed a function for it", async () => {
    const deploy = vi.fn(async () => ({ containerId: "x" }));
    const update = vi.fn(async () => ({ state: "updating" }));
    const h = await handlerFor("cloudnet", { "containers.deploy": deploy, "node.update": update, "firewall.status": deploy });
    for (const type of ["containers.deploy", "node.update", "firewall.status", "node.autonomy", "node.hardening", "files.read"]) {
      const answer = await h.handle(signedOrder(type, {}));
      expect(answer, type).toMatchObject({
        ok: false,
        error: { code: "WRONG_ROLE", message: `This is a cloudnet runner: it does not take ${type}` },
      });
    }
    expect(deploy).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("carries out its own orders and the shared ones", async () => {
    const ports = vi.fn(async () => ({ opened: [], fixed: [] }));
    const version = vi.fn(async () => ({ version: "1.0.0" }));
    const h = await handlerFor("cloudnet", { "cloudnet.ports": ports, "node.version": version });
    expect(await h.handle(signedOrder("cloudnet.ports", {}))).toMatchObject({ ok: true, result: { opened: [], fixed: [] } });
    expect(await h.handle(signedOrder("node.version", {}))).toMatchObject({ ok: true, result: { version: "1.0.0" } });
    expect(ports).toHaveBeenCalledTimes(1);
    expect(version).toHaveBeenCalledTimes(1);
  });

  it("answers UNKNOWN_ORDER for an order of its role it has no function for, and for a type nobody takes", async () => {
    const h = await handlerFor("cloudnet", {});
    expect(await h.handle(signedOrder("cloudnet.rest", {}))).toMatchObject({ ok: false, error: { code: "UNKNOWN_ORDER" } });
    expect(await h.handle(signedOrder("containers.exec", {}))).toMatchObject({ ok: false, error: { code: "UNKNOWN_ORDER" } });
    expect(await h.handle(signedOrder("__proto__", {}))).toMatchObject({ ok: false, error: { code: "UNKNOWN_ORDER" } });
  });

  it("checks the envelope and the session before the role: a forged or foreign order is not answered at all", async () => {
    const called = vi.fn();
    const h = await handlerFor("cloudnet", { "containers.deploy": called });
    expect(await h.handle(signedOrder("containers.deploy", {}, { session: "another" }))).toBeNull();
    const forged = signOrder(generateKeyPair().privateKeyPem, {
      id: nextId++,
      type: "containers.deploy",
      args: {},
      nodeId: NODE,
      generation: 1,
      issuedAt: Date.now(),
      session: SESSION,
    });
    expect(await h.handle(forged)).toBeNull();
    expect(called).not.toHaveBeenCalled();
  });
});

describe("a servers runner's order handler", () => {
  it("refuses a CloudNet order", async () => {
    const { host, calls } = fakeHostDeps();
    const answer = await (await handlerFor("servers", createHandlers({ host }))).handle(
      signedOrder("cloudnet.rest", { method: "GET", path: "/api/v3/node", query: {} }),
    );
    expect(answer).toMatchObject({ ok: false, error: { code: "WRONG_ROLE" } });
    expect(calls).toEqual([]);
  });

  it("is a servers runner as orders.ts builds it, unchanged for the panel's orders", async () => {
    const { host, calls } = fakeHostDeps();
    const h = new ServersOrderHandler({
      nodeId: NODE,
      panelPublicKey: panel.publicKey,
      store: await storeFor(),
      ownSession: (id) => id === SESSION,
      host,
    });
    for (const type of ["cloudnet.rest", "cloudnet.openPort", "cloudnet.closePort", "cloudnet.restart", "cloudnet.ports", "cloudnet.hostMetrics"]) {
      expect(await h.handle(signedOrder(type, {})), type).toMatchObject({
        ok: false,
        error: { code: "WRONG_ROLE", message: `This is a servers runner: it does not take ${type}` },
      });
    }
    expect(calls).toEqual([]);
    expect(await h.handle(signedOrder("node.uptime", {}))).toMatchObject({ ok: true });
    expect(calls).toEqual(["system.uptimeSeconds"]);
  });
});

describe("a refused order", () => {
  it("is noted: the same envelope gets the same answer, and a handler that starts again answers ALREADY_TAKEN", async () => {
    const store = await storeFor();
    const h = await handlerFor("cloudnet", {}, store);
    const envelope = signedOrder("containers.deploy", {});
    const id = (JSON.parse(Buffer.from(envelope.order, "base64url").toString("utf-8")) as { id: number }).id;
    const first = await h.handle(envelope);
    expect(first).toMatchObject({ orderId: id, ok: false, error: { code: "WRONG_ROLE" } });
    expect(await h.handle(envelope)).toEqual(first);
    expect(store.state.lastOrder).toEqual({ generation: 1, id });
    await store.settled();
    expect((await loadState(dir))?.lastOrder).toEqual({ generation: 1, id });

    const again = await handlerFor("cloudnet", {}, new StateStore(dir, (await loadState(dir))!));
    expect(await again.handle(envelope)).toMatchObject({ orderId: id, ok: false, error: { code: "ALREADY_TAKEN" } });
  });
});

describe("enrolling", () => {
  /** A panel that answers an enrollment as the real one does, and keeps what it was sent. */
  function panelThatEnrolls(sent: Record<string, unknown>[]): typeof fetch {
    return (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      const generation = 1;
      const issuedAt = Date.now();
      const signature = signBytes(
        panel.privateKeyPem,
        statement("enrolled", NODE, body.publicKey as string, generation, issuedAt),
      );
      return new Response(
        JSON.stringify({
          nodeId: NODE,
          nodeName: "n",
          panelPublicKey: panel.publicKey,
          panelId: "p",
          generation,
          issuedAt,
          signature,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
  }

  it("sends role only for cloudnet", async () => {
    const token = "a".repeat(43);
    const cases: [NodeRole | undefined, unknown][] = [
      [undefined, undefined],
      ["servers", undefined],
      ["cloudnet", "cloudnet"],
    ];
    for (const [role, said] of cases) {
      const sent: Record<string, unknown>[] = [];
      const stateDir = await mkdtemp(path.join(dir, "enroll-"));
      await enroll({
        panelUrl: "https://panel.test",
        token,
        stateDir,
        fetch: panelThatEnrolls(sent),
        ...(role ? { role } : {}),
      });
      expect(sent).toHaveLength(1);
      if (said === undefined) expect(Object.keys(sent[0]), String(role)).not.toContain("role");
      else expect(sent[0].role).toBe(said);
      // What a runner sent before there was a node on the panel's machine, field by field.
      expect(Object.keys(sent[0])).toEqual([
        "token",
        "publicKey",
        "proof",
        "runnerVersion",
        ...(said === undefined ? [] : ["role"]),
      ]);
    }
  });

  it("sends the claim of the panel's own machine only as a CloudNet runner, and never a broken one", async () => {
    const token = "a".repeat(43);
    const local = { nonce: "A".repeat(43), proxyPort: 44950, servicePorts: [44955, 45954] as const, memoryMaxMb: 2048 };
    const send = async (role: NodeRole, claim: typeof local) => {
      const sent: Record<string, unknown>[] = [];
      const stateDir = await mkdtemp(path.join(dir, "enroll-"));
      await enroll({ panelUrl: "https://panel.test", token, stateDir, fetch: panelThatEnrolls(sent), role, local: claim }).catch(
        (err: unknown) => sent.push({ failed: String(err) }),
      );
      return sent;
    };
    expect((await send("cloudnet", local))[0].local).toEqual(local);
    expect((await send("servers", local))[0]).not.toHaveProperty("local");
    const broken = await send("cloudnet", { ...local, proxyPort: 45000 });
    expect(broken).toHaveLength(1);
    expect(broken[0].failed).toContain("outside the services' ports");
  });
});

describe("the channel", () => {
  it("refuses to run when the runner is not enrolled, before it sets anything up", async () => {
    const orders = vi.fn();
    await expect(runChannel({ stateDir: dir, orders, takeOff: "take it off", log: () => {} })).rejects.toThrow(/not enrolled/);
    expect(orders).not.toHaveBeenCalled();
  });

  it("keeps a servers runner that is not enrolled from starting its routing, firewall list or anything else", async () => {
    const routing = vi.fn(async () => {});
    const firewall = vi.fn(async () => {});
    const { host, calls } = fakeHostDeps();
    await expect(
      runRunner({ stateDir: dir, host, log: () => {}, routing: { start: routing }, firewall: { start: firewall } }),
    ).rejects.toThrow(/not enrolled/);
    expect(routing).not.toHaveBeenCalled();
    expect(firewall).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("hands the order setup its state, its client and the sessions it holds, once, before the first request", async () => {
    await storeFor();
    await saveKey();
    const seen: string[] = [];
    const stop = new AbortController();
    const panelFetch: typeof fetch = async (input) => {
      seen.push(`request ${new URL(String(input)).pathname}`);
      stop.abort();
      throw new TypeError("fetch failed");
    };
    await runChannel({
      takeOff: "take it off",
      stateDir: dir,
      fetch: panelFetch,
      signal: stop.signal,
      timing: { backoffMinMs: 10, backoffMaxMs: 20, stopWaitMs: 100 },
      log: () => {},
      orders: (setup) => {
        seen.push("orders");
        expect(setup.store.state.nodeId).toBe(NODE);
        expect(setup.client.panelUrl).toBe("https://panel.test");
        expect(setup.ownSession("anything")).toBe(false);
        expect(setup.signal).toBe(stop.signal);
        return new OrderHandler({
          nodeId: setup.store.state.nodeId,
          panelPublicKey: setup.store.state.panelPublicKey,
          store: setup.store,
          ownSession: setup.ownSession,
          role: "cloudnet",
          handlers: {},
        });
      },
    });
    expect(seen[0]).toBe("orders");
    expect(seen[1]).toMatch(/^request \/api\/runner\//);
    expect(seen.filter((one) => one === "orders")).toHaveLength(1);
  });
});

async function saveKey(): Promise<void> {
  const { storeKey } = await import("@/host/runner/state");
  await storeKey(dir, generateKeyPair().privateKeyPem);
}

describe("what the channel and the role-free order handler are built from", () => {
  const HOST_DIR = path.resolve(__dirname, "..", "..", "host");

  /** Every host file a file loads, following value imports only (an `import type` loads nothing). */
  function reach(entry: string): Set<string> {
    const seen = new Set<string>();
    const outside = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const { specifier, typeOnly } of importDetails(readFileSync(file, "utf-8"))) {
        if (typeOnly) continue;
        if (!specifier.startsWith(".")) {
          outside.add(specifier);
          continue;
        }
        const base = path.resolve(path.dirname(file), specifier);
        const found = [`${base}.ts`, path.join(base, "index.ts"), base].find((one) => existsSync(one) && one.endsWith(".ts"));
        if (!found) throw new Error(`Cannot resolve ${specifier} from ${file}`);
        visit(found);
      }
    };
    visit(path.join(HOST_DIR, entry));
    const files = new Set([...seen].map((file) => path.relative(HOST_DIR, file).split(path.sep).join("/")));
    for (const specifier of outside) files.add(`package:${specifier}`);
    return files;
  }

  const BANNED = [
    "runner/handlers.ts",
    "runner/autonomy.ts",
    "runner/events.ts",
    "runner/streams.ts",
    "runner/transfer.ts",
    "runner/jobs.ts",
    "runner/self-update.ts",
    "runner/orders.ts",
    "runner/runner.ts",
    "types.ts",
    "guard.ts",
  ];

  it.each(["runner/channel.ts", "runner/order-handler.ts", "runner/answer-error.ts"])(
    "%s reaches no servers code, no Docker and no process",
    (entry) => {
      const files = reach(entry);
      for (const banned of BANNED) expect(files.has(banned), `${entry} reaches ${banned}`).toBe(false);
      for (const file of files) {
        expect(file.startsWith("routing/"), `${entry} reaches ${file}`).toBe(false);
        if (file.startsWith("local/")) expect(file, `${entry} reaches ${file}`).toBe("local/write-whole.ts");
        if (file.startsWith("package:")) {
          expect(file.startsWith("package:node:"), `${entry} loads ${file}`).toBe(true);
          expect(file, `${entry} loads ${file}`).not.toBe("package:node:child_process");
        }
      }
    },
  );
});
