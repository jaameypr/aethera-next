import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockRestart = vi.fn();
const mockRecreate = vi.fn();
const mockGetServer = vi.fn();
const mockAssertPermission = vi.fn();

vi.mock("@/lib/services/server.service", () => ({
  getServer: mockGetServer,
  beginRestartServer: mockRestart,
  beginRecreateServer: mockRecreate,
}));
const mockSchedule = vi.fn();
const mockCancel = vi.fn();
vi.mock("@/lib/services/scheduled-restart.service", () => ({
  scheduleRestart: mockSchedule,
  cancelScheduledRestart: mockCancel,
}));
vi.mock("@/lib/services/server-access", () => ({
  assertServerPermission: mockAssertPermission,
}));
vi.mock("@/lib/auth/guards", () => ({
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: { id: string } }) => unknown) =>
    (req: NextRequest, params: { id: string }) =>
      handler(req, { session: { userId: "u1" }, params }),
}));

type RouteContext = { params: Promise<Record<string, string>> };
const context = { id: "s1" } as unknown as RouteContext;

function post(path: string, body?: unknown) {
  return new NextRequest(`http://localhost/api/servers/s1/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetServer.mockResolvedValue({ _id: "s1" });
  mockAssertPermission.mockResolvedValue(undefined);
  mockRestart.mockResolvedValue(undefined);
  mockRecreate.mockResolvedValue(undefined);
});

describe("POST /restart (normal restart)", () => {
  it("begins a restart that keeps the container", async () => {
    const route = await import("@/app/api/servers/[id]/restart/route");

    const res = await route.POST(post("restart"), context);

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: "stopping" });
    expect(mockRestart).toHaveBeenCalledWith("s1", "u1");
    expect(mockRecreate).not.toHaveBeenCalled();
  });

  it("is refused without the permission to start the server", async () => {
    const { forbidden } = await import("@/lib/api/errors");
    mockAssertPermission.mockRejectedValue(forbidden());
    const route = await import("@/app/api/servers/[id]/restart/route");

    const res = await route.POST(post("restart"), context);

    expect(res.status).toBe(403);
    expect(mockAssertPermission).toHaveBeenCalledWith({ _id: "s1" }, "u1", "server.start");
    expect(mockRestart).not.toHaveBeenCalled();
  });

  it("answers 404 for a server that does not exist", async () => {
    mockGetServer.mockResolvedValue(null);
    const route = await import("@/app/api/servers/[id]/restart/route");

    const res = await route.POST(post("restart"), context);

    expect(res.status).toBe(404);
  });
});

describe("POST /recreate (hard restart)", () => {
  it("passes on what to do about a newer Minecraft version", async () => {
    const route = await import("@/app/api/servers/[id]/recreate/route");

    const res = await route.POST(post("recreate", { versionAction: "update" }), context);

    expect(res.status).toBe(202);
    expect(mockRecreate).toHaveBeenCalledWith("s1", "u1", { versionAction: "update" });
  });

  it("works without a body", async () => {
    const route = await import("@/app/api/servers/[id]/recreate/route");

    const res = await route.POST(post("recreate"), context);

    expect(res.status).toBe(202);
    expect(mockRecreate).toHaveBeenCalledWith("s1", "u1", { versionAction: undefined });
  });

  it("answers 409 with both versions when an update has to be decided first", async () => {
    const { VersionUpdateAvailableError } = await import("@/lib/api/errors");
    mockRecreate.mockRejectedValue(new VersionUpdateAvailableError("1.21.3", "1.21.4"));
    const route = await import("@/app/api/servers/[id]/recreate/route");

    const res = await route.POST(post("recreate", {}), context);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "VERSION_UPDATE_AVAILABLE",
      current: "1.21.3",
      latest: "1.21.4",
    });
  });
});

describe("/scheduled-restart (a restart planned for later)", () => {
  const PLAN = { at: "2026-12-04T20:00:00.000Z", hard: false, announce: true, message: "Update" };

  it("plans the restart in the name of whoever asked", async () => {
    mockSchedule.mockResolvedValue(PLAN);
    const route = await import("@/app/api/servers/[id]/scheduled-restart/route");
    const body = { inMinutes: 30, hard: false, announce: true, message: "Update", locale: "de" };

    const res = await route.POST(post("scheduled-restart", body), context);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(PLAN);
    expect(mockSchedule).toHaveBeenCalledWith("s1", "u1", body);
  });

  it("answers a plan that cannot be with what is wrong about it", async () => {
    const { badRequest } = await import("@/lib/api/errors");
    mockSchedule.mockRejectedValue(badRequest("The time of the restart must lie in the future"));
    const route = await import("@/app/api/servers/[id]/scheduled-restart/route");

    const res = await route.POST(post("scheduled-restart", { at: "2020-01-01" }), context);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/in the future/);
  });

  it("takes the plan back", async () => {
    mockCancel.mockResolvedValue(undefined);
    const route = await import("@/app/api/servers/[id]/scheduled-restart/route");

    const res = await route.DELETE(
      new NextRequest("http://localhost/api/servers/s1/scheduled-restart", { method: "DELETE" }),
      context,
    );

    expect(res.status).toBe(204);
    expect(mockCancel).toHaveBeenCalledWith("s1");
  });

  it("needs the permission to start the server, as a restart does", async () => {
    const { forbidden } = await import("@/lib/api/errors");
    mockAssertPermission.mockRejectedValue(forbidden());
    const route = await import("@/app/api/servers/[id]/scheduled-restart/route");

    const plan = await route.POST(post("scheduled-restart", { inMinutes: 30 }), context);
    const cancel = await route.DELETE(
      new NextRequest("http://localhost/api/servers/s1/scheduled-restart", { method: "DELETE" }),
      context,
    );

    expect([plan.status, cancel.status]).toEqual([403, 403]);
    expect(mockAssertPermission).toHaveBeenCalledWith({ _id: "s1" }, "u1", "server.start");
    expect(mockSchedule).not.toHaveBeenCalled();
    expect(mockCancel).not.toHaveBeenCalled();
  });
});
