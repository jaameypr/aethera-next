import { describe, it, expect, vi, beforeEach } from "vitest";

// How far a restore is that a node's runner still runs, as the panel asks for
// it: a runner that does not know the order (before protocol 5, or an early
// one of it), one that does not answer, and one that answers wrongly say
// nothing, and the panel goes by the last it saw. Never an error.

const outbox = vi.hoisted(() => ({
  sent: [] as { type: string; args: Record<string, unknown>; timeoutMs?: number }[],
  answer: async (): Promise<unknown> => null,
}));
const online = vi.hoisted(() => ({ yes: true }));

vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async (_node: string, type: string, args: Record<string, unknown>, timeoutMs?: number) => {
    outbox.sent.push({ type, args, timeoutMs });
    return outbox.answer();
  }),
}));
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: vi.fn(() => online.yes),
}));

import { OrderError } from "@/lib/nodes/outbox";
import { restoreProgressOf } from "@/lib/nodes/remote-host";
import { forgetRunners, noteRunner } from "@/lib/nodes/runner-support";

const NODE = "65f0000000000000000000b2";
const SERVER = "65f000000000000000000001";

beforeEach(() => {
  outbox.sent.length = 0;
  outbox.answer = async () => ({ progress: { percent: 40, message: "Extracting world" } });
  online.yes = true;
  forgetRunners();
});

describe("a restore a node still runs", () => {
  it("is asked for with the server's id, and no longer than a page waits", async () => {
    noteRunner(NODE, { version: "1.4.0", protocol: 5 });
    expect(await restoreProgressOf(NODE, SERVER)).toEqual({ progress: { percent: 40, message: "Extracting world" } });
    expect(outbox.sent).toEqual([{ type: "backups.progress", args: { serverId: SERVER }, timeoutMs: expect.any(Number) }]);
    expect(outbox.sent[0].timeoutMs).toBeLessThanOrEqual(5_000);
  });

  it.each([2, 3, 4])("is not asked of a runner of protocol %i", async (protocol) => {
    noteRunner(NODE, { version: "1.3.0", protocol });
    expect(await restoreProgressOf(NODE, SERVER)).toBeNull();
    expect(outbox.sent).toEqual([]);
  });

  it("is not asked of a node that is away", async () => {
    online.yes = false;
    expect(await restoreProgressOf(NODE, SERVER)).toBeNull();
    expect(outbox.sent).toEqual([]);
  });

  it.each([
    ["does not know the order", new OrderError("This runner does not take the order", "UNKNOWN_ORDER")],
    ["does not answer in time", new OrderError("The node did not answer in time", "TIMEOUT")],
    ["answers what cannot be read", new OrderError("The answer is not one", "INVALID_ANSWER")],
  ])("is not known when its runner %s", async (_what, error) => {
    outbox.answer = async () => {
      throw error;
    };
    expect(await restoreProgressOf(NODE, SERVER)).toBeNull();
  });
});
