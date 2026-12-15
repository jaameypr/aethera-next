import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHandlers } from "@/host/runner/handlers";

// The panel's host for a node, and a port over UDP: a runner before protocol
// 5 is not asked about one (it refuses the field), and one that refuses it
// all the same says nothing about the port. A port over TCP is asked as ever.

const outbox = vi.hoisted(() => ({
  sent: [] as { type: string; args: Record<string, unknown> }[],
  answer: async (): Promise<unknown> => ({ status: "free" }),
}));

vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async (_node: string, type: string, args: Record<string, unknown>) => {
    outbox.sent.push({ type, args });
    return outbox.answer();
  }),
}));
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: vi.fn(() => true),
}));

import { createRemoteHost } from "@/lib/nodes/remote-host";
import { OrderError } from "@/lib/nodes/outbox";
import { forgetRunners, noteRunner } from "@/lib/nodes/runner-support";

const NODE = "65f0000000000000000000b2";
const CONTAINER = "a".repeat(64);

beforeEach(() => {
  outbox.sent.length = 0;
  outbox.answer = async () => ({ status: "free" });
  forgetRunners();
});

describe("the panel's host for a node, and a port over UDP", () => {
  it("asks a runner of protocol 5 about it, and one that has not said its protocol", async () => {
    const host = createRemoteHost(NODE);
    outbox.answer = async () => ({ status: "taken", by: "listener" });
    noteRunner(NODE, { version: "1.4.0", protocol: 5 });
    expect(await host.ports.check(24454, { protocol: "udp", ignoreContainerId: CONTAINER })).toEqual({
      status: "taken",
      by: "listener",
    });
    forgetRunners();
    await host.ports.check(24454, { protocol: "udp" });
    expect(outbox.sent).toEqual([
      { type: "ports.check", args: { port: 24454, ignoreContainerId: CONTAINER, protocol: "udp" } },
      { type: "ports.check", args: { port: 24454, protocol: "udp" } },
    ]);
  });

  it.each([2, 3, 4])("does not ask a runner of protocol %i: whether the port is free is not known", async (protocol) => {
    noteRunner(NODE, { version: "1.3.0", protocol });
    const host = createRemoteHost(NODE);
    expect(await host.ports.check(24454, { protocol: "udp" })).toMatchObject({ status: "unknown" });
    expect(outbox.sent).toEqual([]);
    // Over TCP it is asked as ever, with no field it does not take.
    await host.ports.check(25565, { protocol: "tcp", quick: true });
    expect(outbox.sent).toEqual([{ type: "ports.check", args: { port: 25565, quick: true } }]);
  });

  it("takes the refusal of the field as not known, in the words a runner without it says it in", async () => {
    noteRunner(NODE, { version: "1.4.0", protocol: 5 });
    // The words of the runner's own check of its arguments, for a field it does not know.
    const handlers = createHandlers({ host: {}, transfers: {} } as never);
    const said = await Promise.resolve(handlers["ports.check"]({ port: 1, protcol: "udp" })).then(
      () => null,
      (err: Error) => err.message,
    );
    expect(said).toBe('This order does not take "protcol"');

    const host = createRemoteHost(NODE);
    outbox.answer = async () => {
      throw new OrderError('This order does not take "protocol"', "REFUSED");
    };
    expect(await host.ports.check(24454, { protocol: "udp" })).toMatchObject({ status: "unknown" });
    // Any other refusal is one.
    outbox.answer = async () => {
      throw new OrderError("This is not a container", "REFUSED");
    };
    await expect(host.ports.check(24454, { protocol: "udp" })).rejects.toMatchObject({ code: "REFUSED" });
  });
});
