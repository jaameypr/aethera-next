import { describe, it, expect, vi, beforeEach } from "vitest";
import { FIREWALL_PROTOCOL, ROUTING_PROTOCOL } from "@/host/protocol/messages";
import type { FirewallState } from "@/host/types";

// The panel's host for a node, and the firewall's status a runner before
// protocol 4 does not know: the order is not sent to it; the refusal comes
// before the outbox.

const outbox = vi.hoisted(() => ({ sent: [] as { type: string; args: Record<string, unknown> }[] }));

const STATE: FirewallState = {
  on: true,
  ports: [{ port: 25565, proto: "tcp" }],
  sshPorts: [22],
  appliedAt: "2026-12-13T10:00:00Z",
  error: null,
};

vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async (_node: string, type: string, args: Record<string, unknown>) => {
    outbox.sent.push({ type, args });
    return STATE;
  }),
}));
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: vi.fn(() => true),
}));

import { createRemoteHost } from "@/lib/nodes/remote-host";
import { forgetRunners, noteRunner } from "@/lib/nodes/runner-support";
import { FIREWALL_NEEDS_UPDATE_TEXT } from "@/lib/api/errors";

const NODE = "65f0000000000000000000b2";
const TOO_OLD = {
  code: "REFUSED",
  message: "The runner on this node is too old for the firewall's status: update it (Admin → Nodes)",
};

beforeEach(() => {
  outbox.sent.length = 0;
  forgetRunners();
});

describe("the panel's host for a node, and the firewall's status", () => {
  it("refuses firewall.status for a runner of protocol 3 before the outbox, and sends it at 4", async () => {
    expect(FIREWALL_NEEDS_UPDATE_TEXT).toBe(TOO_OLD.message);
    const host = createRemoteHost(NODE);

    noteRunner(NODE, { version: "1.3.0", protocol: ROUTING_PROTOCOL });
    await expect(host.firewall.status()).rejects.toMatchObject(TOO_OLD);
    noteRunner(NODE, { version: "1.2.0", protocol: 2 });
    await expect(host.firewall.status()).rejects.toMatchObject(TOO_OLD);
    expect(outbox.sent).toEqual([]);

    noteRunner(NODE, { version: "1.4.0", protocol: FIREWALL_PROTOCOL });
    expect(await host.firewall.status()).toEqual(STATE);
    expect(outbox.sent).toEqual([{ type: "firewall.status", args: {} }]);
  });

  it("sends it to a runner that has not said its protocol in this process", async () => {
    expect(await createRemoteHost(NODE).firewall.status()).toEqual(STATE);
    expect(outbox.sent).toEqual([{ type: "firewall.status", args: {} }]);
  });
});
