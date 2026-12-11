import { describe, it, expect, vi, beforeEach } from "vitest";
import { ROUTING_PROTOCOL } from "@/host/protocol/messages";
import type { ContainerSpec, RoutingState } from "@/host/types";

// The panel's host for a node, and the routing a runner of protocol 2 does
// not know (#78, Done when 3): neither the routing orders nor the routing
// fields of a spec are sent to it; the refusal comes before the outbox.

const outbox = vi.hoisted(() => ({ sent: [] as { type: string; args: Record<string, unknown> }[] }));

const STATE: RoutingState = { router: "running", current: true, startedAt: 1, detail: null, routes: [], networks: 0 };

vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async (_node: string, type: string, args: Record<string, unknown>) => {
    outbox.sent.push({ type, args });
    return type === "containers.deploy" ? { containerId: "c-1", status: "running" } : STATE;
  }),
}));
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: vi.fn(() => true),
}));

import { createRemoteHost } from "@/lib/nodes/remote-host";
import { forgetRunners, noteRunner } from "@/lib/nodes/runner-support";

const NODE = "65f0000000000000000000b1";
const SERVER = { id: "65f0000000000000000000a1", projectKey: "proj", identifier: "smp" };
const WISH = { domain: "play.example.com", routes: [{ name: "smp", server: SERVER }] };
const TOO_OLD = { code: "REFUSED", message: "The runner on this node is too old for routing: update it (Admin → Nodes)" };
const ROUTED: ContainerSpec = { preset: "minecraft", routing: { proxy: "paper" } };
const OFF: ContainerSpec = { preset: "minecraft", proxyOff: "fabric" };

beforeEach(() => {
  outbox.sent.length = 0;
  forgetRunners();
});

describe("the panel's host for a node whose runner speaks protocol 2", () => {
  beforeEach(() => noteRunner(NODE, { version: "1.2.0", protocol: 2 }));

  it("refuses routing.apply, routing.status and routing.restartRouter before anything reaches the outbox", async () => {
    const host = createRemoteHost(NODE);
    await expect(host.routing.apply(WISH)).rejects.toMatchObject(TOO_OLD);
    await expect(host.routing.status()).rejects.toMatchObject(TOO_OLD);
    await expect(host.routing.restartRouter()).rejects.toMatchObject(TOO_OLD);
    expect(outbox.sent).toEqual([]);
  });

  it("refuses a deploy with routing or proxyOff before anything reaches the outbox, and sends one without them as before", async () => {
    const host = createRemoteHost(NODE);
    await expect(host.containers.deploy(SERVER, ROUTED)).rejects.toMatchObject(TOO_OLD);
    await expect(host.containers.deploy(SERVER, OFF)).rejects.toMatchObject(TOO_OLD);
    expect(outbox.sent).toEqual([]);

    await host.containers.deploy(SERVER, { preset: "minecraft" });
    expect(outbox.sent).toEqual([
      {
        type: "containers.deploy",
        args: { server: SERVER, spec: { preset: "minecraft" } },
      },
    ]);
  });
});

describe("the panel's host for a node whose runner speaks protocol 3", () => {
  beforeEach(() => noteRunner(NODE, { version: "1.3.0", protocol: ROUTING_PROTOCOL }));

  it("sends the routing orders and a spec's routing fields", async () => {
    const host = createRemoteHost(NODE);
    await host.routing.apply(WISH);
    await host.routing.status();
    await host.routing.restartRouter();
    await host.containers.deploy(SERVER, ROUTED);
    await host.containers.deploy(SERVER, OFF);
    expect(outbox.sent).toEqual([
      { type: "routing.apply", args: { wish: WISH } },
      { type: "routing.status", args: {} },
      { type: "routing.restartRouter", args: {} },
      { type: "containers.deploy", args: { server: SERVER, spec: ROUTED } },
      { type: "containers.deploy", args: { server: SERVER, spec: OFF } },
    ]);
  });
});
