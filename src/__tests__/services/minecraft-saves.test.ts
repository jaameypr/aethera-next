import { describe, it, expect, vi, beforeEach } from "vitest";

// save-on says whether auto-save is on again: a backup's mark is cleared
// only then, and save-on is sent again otherwise.

const server = vi.hoisted(() => ({
  record: null as null | { host?: string; containerId?: string; status: string },
  send: vi.fn(),
  inspect: vi.fn(),
}));

vi.mock("@/lib/db/connection", () => ({ connectDB: async () => {} }));
vi.mock("@/lib/db/models/server", () => ({
  ServerModel: { findById: () => ({ select: () => ({ lean: async () => server.record }) }) },
}));
vi.mock("@/lib/hosts", () => ({ hostFor: () => ({ containers: { inspect: server.inspect } }) }));
vi.mock("@/lib/services/server.service", () => ({ sendConsoleCommand: server.send }));

import { issueMinecraftSaveOn } from "@/lib/services/minecraft-saves";

beforeEach(() => {
  server.record = { host: "65f000000000000000000009", containerId: "c1", status: "running" };
  server.send.mockReset();
  server.inspect.mockReset();
});

describe("save-on", () => {
  it("got through when the console took it", async () => {
    server.send.mockResolvedValue(undefined);
    expect(await issueMinecraftSaveOn("s1")).toBe(true);
  });

  it("did not get through when the server's node cannot be reached", async () => {
    server.send.mockRejectedValue(new Error("The node cannot be reached"));
    server.inspect.mockRejectedValue(new Error("The node cannot be reached"));
    expect(await issueMinecraftSaveOn("s1")).toBe(false);
  });

  it("did not get through when the console refused it while the server runs", async () => {
    server.send.mockRejectedValue(new Error("attach failed"));
    server.inspect.mockResolvedValue({ state: { running: true } });
    expect(await issueMinecraftSaveOn("s1")).toBe(false);
  });

  it("is not needed for a server that is stopped, has no container, or is gone", async () => {
    server.send.mockRejectedValue(new Error("Server is not running"));
    server.inspect.mockResolvedValue({ state: { running: false } });
    expect(await issueMinecraftSaveOn("s1")).toBe(true);
    server.record = { status: "stopped" };
    expect(await issueMinecraftSaveOn("s1")).toBe(true);
    server.record = null;
    expect(await issueMinecraftSaveOn("s1")).toBe(true);
  });
});
