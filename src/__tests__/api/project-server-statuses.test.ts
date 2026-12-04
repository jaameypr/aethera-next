import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockListServers = vi.fn();
vi.mock("@/lib/services/server.service", () => ({
  listServers: mockListServers,
}));
vi.mock("@/lib/auth/guards", () => ({
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: { key: string } }) => unknown) =>
    (req: NextRequest, params: { key: string }) =>
      handler(req, { session: { userId: "u1" }, params }),
}));

type RouteContext = { params: Promise<Record<string, string>> };

beforeEach(() => {
  vi.clearAllMocks();
});

async function get() {
  const route = await import("@/app/api/projects/[key]/servers/status/route");
  return route.GET(
    new NextRequest("http://localhost/api/projects/proj/servers/status"),
    { key: "proj" } as unknown as RouteContext,
  );
}

describe("GET /api/projects/[key]/servers/status", () => {
  it("answers with the status of each of the project's servers, and nothing else about them", async () => {
    mockListServers.mockResolvedValue([
      { _id: { toString: () => "a" }, status: "running", env: { RCON_PASSWORD: "secret" } },
      { _id: { toString: () => "b" }, status: "stopped" },
    ]);

    const res = await get();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ statuses: { a: "running", b: "stopped" } });
    expect(mockListServers).toHaveBeenCalledWith("proj", "u1");
  });

  it("is never cached: it is asked for to find out what changed", async () => {
    mockListServers.mockResolvedValue([]);

    const res = await get();

    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers with nothing for someone who is not in the project", async () => {
    // listServers returns no servers for a user without access.
    mockListServers.mockResolvedValue([]);

    expect(await (await get()).json()).toEqual({ statuses: {} });
  });
});
