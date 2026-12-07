import { describe, it, expect, beforeEach, vi } from "vitest";

// Routes outside withAuth that change something: refused while the panel is
// in maintenance. A new node does not enroll; the Discord module sends no
// console command. Without maintenance both run as before.

const enrollRunner = vi.fn(async () => ({ nodeId: "65f0000000000000000000a1" }));
vi.mock("@/lib/nodes/node.service", () => ({ enrollRunner: (...a: unknown[]) => enrollRunner(...(a as [])) }));

const sendConsoleCommand = vi.fn(async () => undefined);
vi.mock("@/lib/services/server.service", () => ({
  getServer: vi.fn(async () => ({ _id: "s1", status: "running" })),
  sendConsoleCommand: (...a: unknown[]) => sendConsoleCommand(...(a as [])),
}));
vi.mock("@/lib/services/discord-module.service", () => ({ verifyDiscordModuleApiKey: vi.fn(async () => true) }));

let maintenance: typeof import("@/lib/services/maintenance");

beforeEach(async () => {
  enrollRunner.mockClear();
  sendConsoleCommand.mockClear();
  maintenance = await import("@/lib/services/maintenance");
  maintenance.forgetMaintenance();
});

const inMaintenance = () => {
  globalThis.aetheraMaintenance = { loaded: true, value: { since: new Date(), reason: "move", by: null } };
};

let address = 0;
function enrollRequest(): Request {
  address += 1;
  return new Request("https://panel.test/api/runner/enroll", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `10.9.0.${address}` },
    body: JSON.stringify({ token: "t", publicKey: "k" }),
  });
}

function commandRequest(): Request {
  return new Request("https://panel.test/api/discord/callback/command", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer key" },
    body: JSON.stringify({ serverId: "65f0000000000000000000b1", command: "whitelist add steve" }),
  });
}

describe("enrolling a runner", () => {
  it("is refused with 503 MAINTENANCE, before the token is looked at", async () => {
    const { POST } = await import("@/app/api/runner/enroll/route");
    inMaintenance();
    const res = await POST(enrollRequest() as never, undefined as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "MAINTENANCE" });
    expect(enrollRunner).not.toHaveBeenCalled();
  });

  it("runs as before without maintenance", async () => {
    const { POST } = await import("@/app/api/runner/enroll/route");
    const res = await POST(enrollRequest() as never, undefined as never);
    expect(res.status).toBe(200);
    expect(enrollRunner).toHaveBeenCalledOnce();
  });
});

describe("a console command from the Discord module", () => {
  it("is refused with 503 MAINTENANCE", async () => {
    const { POST } = await import("@/app/api/discord/callback/command/route");
    inMaintenance();
    const res = await POST(commandRequest() as never);
    expect(res.status).toBe(503);
    expect(sendConsoleCommand).not.toHaveBeenCalled();
  });

  it("runs as before without maintenance", async () => {
    const { POST } = await import("@/app/api/discord/callback/command/route");
    const res = await POST(commandRequest() as never);
    expect(res.status).toBeLessThan(300);
    expect(sendConsoleCommand).toHaveBeenCalledOnce();
  });
});
