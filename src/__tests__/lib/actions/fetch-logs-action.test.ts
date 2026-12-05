import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getServer: vi.fn(),
  fetchLogs: vi.fn(),
  canAccessServer: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/guards", () => ({
  requireSession: vi.fn().mockResolvedValue({ userId: "u1", roles: [] }),
}));
vi.mock("@/lib/db/connection", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/db/models/server", () => ({ ServerModel: {} }));
vi.mock("@/lib/services/server.service", () => ({
  getServer: mocks.getServer,
  fetchLogs: mocks.fetchLogs,
}));
vi.mock("@/lib/services/blueprint.service", () => ({}));
vi.mock("@/lib/services/server-access", () => ({
  canAccessServer: mocks.canAccessServer,
  assertServerPermission: vi.fn(),
}));
vi.mock("@/lib/services/project-access", () => ({
  assertProjectAdmin: vi.fn(),
}));

let actions: typeof import("@/app/(app)/actions/servers");

beforeEach(async () => {
  vi.clearAllMocks();
  actions = await import("@/app/(app)/actions/servers");
});

describe("fetchLogsAction", () => {
  it("refuses a user who has no access to the server", async () => {
    mocks.getServer.mockResolvedValue({ _id: "s1", projectKey: "p" });
    mocks.canAccessServer.mockResolvedValue(false);

    await expect(actions.fetchLogsAction({ serverId: "s1" })).rejects.toThrow(
      /permission denied/i,
    );
    expect(mocks.fetchLogs).not.toHaveBeenCalled();
  });

  it("refuses an unknown server without reading logs", async () => {
    mocks.getServer.mockResolvedValue(null);

    await expect(actions.fetchLogsAction({ serverId: "nope" })).rejects.toThrow(
      /server not found/i,
    );
    expect(mocks.canAccessServer).not.toHaveBeenCalled();
    expect(mocks.fetchLogs).not.toHaveBeenCalled();
  });

  it("returns the logs for a user with access", async () => {
    const server = { _id: "s1", projectKey: "p" };
    const entries = [{ timestamp: null, message: "hello" }];
    mocks.getServer.mockResolvedValue(server);
    mocks.canAccessServer.mockResolvedValue(true);
    mocks.fetchLogs.mockResolvedValue(entries);

    await expect(
      actions.fetchLogsAction({ serverId: "s1", lines: 50 }),
    ).resolves.toEqual(entries);
    expect(mocks.canAccessServer).toHaveBeenCalledWith(server, "u1");
    expect(mocks.fetchLogs).toHaveBeenCalledWith("s1", 50);
  });
});
