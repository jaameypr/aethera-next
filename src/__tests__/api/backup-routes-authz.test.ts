import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { HttpError } from "@/lib/api/errors";

const mocks = vi.hoisted(() => ({
  getServer: vi.fn(),
  assertServerPermission: vi.fn(),
  assertBackupAccess: vi.fn(),
  assertBackupBelongsToServer: vi.fn(),
  accessibleBackupFilter: vi.fn(),
  shareBackup: vi.fn(),
  restoreBackupViaWorker: vi.fn(),
  deleteBackup: vi.fn(),
  restoreBackup: vi.fn(),
  describeBackupComponents: vi.fn(),
  backupFind: vi.fn(),
}));

vi.mock("@/lib/auth/guards", () => ({
  withAuth:
    (
      handler: (
        req: NextRequest,
        ctx: { session: { userId: string }; params: Record<string, string> },
      ) => Promise<Response>,
    ) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: "u1" }, params }),
}));
vi.mock("@/lib/db/connection", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/db/models/backup", () => ({
  BackupModel: { find: mocks.backupFind },
}));
vi.mock("@/lib/services/server.service", () => ({ getServer: mocks.getServer }));
vi.mock("@/lib/services/server-access", () => ({
  assertServerPermission: mocks.assertServerPermission,
}));
vi.mock("@/lib/services/backup-access", () => ({
  assertBackupAccess: mocks.assertBackupAccess,
  assertBackupBelongsToServer: mocks.assertBackupBelongsToServer,
  accessibleBackupFilter: mocks.accessibleBackupFilter,
}));
vi.mock("@/lib/services/backup-strategy.service", () => ({
  shareBackup: mocks.shareBackup,
  restoreBackupViaWorker: mocks.restoreBackupViaWorker,
}));
vi.mock("@/lib/services/backup.service", () => ({
  deleteBackup: mocks.deleteBackup,
  restoreBackup: mocks.restoreBackup,
  describeBackupComponents: mocks.describeBackupComponents,
}));

type Ctx = { params: Promise<Record<string, string>> };
const ctx = (params: Record<string, string>) => params as unknown as Ctx;
const denied = () => new HttpError(403, "Permission denied");

const BACKUP = {
  _id: "b1", name: "n", filename: "f.tar.gz", size: 1, components: ["world"],
  status: "completed", strategy: "sync", createdAt: new Date("2026-01-01T00:00:00Z"),
  path: "/data/backup/secret/location.tar.gz",
};

let shareRoute: typeof import("@/app/api/backups/[backupId]/share/route");
let detailRoute: typeof import("@/app/api/backups/[backupId]/route");
let analyzeRoute: typeof import("@/app/api/backups/[backupId]/analyze/route");
let restoreToRoute: typeof import("@/app/api/backups/[backupId]/restore-to/[serverId]/route");
let listRoute: typeof import("@/app/api/backups/list/route");
let serverBackupRoute: typeof import("@/app/api/servers/[id]/backups/[backupId]/route");

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.getServer.mockResolvedValue({ _id: "s1", projectKey: "p" });
  mocks.assertServerPermission.mockResolvedValue(undefined);
  mocks.assertBackupAccess.mockResolvedValue(BACKUP);
  mocks.assertBackupBelongsToServer.mockResolvedValue(BACKUP);
  mocks.deleteBackup.mockResolvedValue({ fileLeftInPlace: false });
  shareRoute = await import("@/app/api/backups/[backupId]/share/route");
  detailRoute = await import("@/app/api/backups/[backupId]/route");
  analyzeRoute = await import("@/app/api/backups/[backupId]/analyze/route");
  restoreToRoute = await import("@/app/api/backups/[backupId]/restore-to/[serverId]/route");
  listRoute = await import("@/app/api/backups/list/route");
  serverBackupRoute = await import("@/app/api/servers/[id]/backups/[backupId]/route");
});

describe("POST /api/backups/[backupId]/share", () => {
  const req = () =>
    new NextRequest("http://localhost/api/backups/b1/share", { method: "POST" });

  it("does not share a backup the caller may not use", async () => {
    mocks.assertBackupAccess.mockRejectedValue(denied());

    const res = await shareRoute.POST(req(), ctx({ backupId: "b1" }));

    expect(res.status).toBe(403);
    expect(mocks.assertBackupAccess).toHaveBeenCalledWith("b1", "u1");
    expect(mocks.shareBackup).not.toHaveBeenCalled();
  });

  it("shares when the caller may use the backup", async () => {
    mocks.shareBackup.mockResolvedValue({ shareUrl: "https://pv/shares/abc", shareId: "abc" });

    const res = await shareRoute.POST(req(), ctx({ backupId: "b1" }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ shareUrl: "https://pv/shares/abc", shareId: "abc" });
    expect(mocks.shareBackup).toHaveBeenCalledWith("b1", false, "u1");
  });
});

describe("GET /api/backups/[backupId]", () => {
  const req = () => new NextRequest("http://localhost/api/backups/b1");

  it("refuses a backup the caller may not use", async () => {
    mocks.assertBackupAccess.mockRejectedValue(denied());
    const res = await detailRoute.GET(req(), ctx({ backupId: "b1" }));
    expect(res.status).toBe(403);
  });

  it("returns the backup without its path on disk", async () => {
    const res = await detailRoute.GET(req(), ctx({ backupId: "b1" }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ _id: "b1", filename: "f.tar.gz", status: "completed" });
    expect(json).not.toHaveProperty("path");
    expect(mocks.assertBackupAccess).toHaveBeenCalledWith("b1", "u1");
  });
});

describe("DELETE /api/backups/[backupId]", () => {
  const req = () => new NextRequest("http://localhost/api/backups/b1", { method: "DELETE" });

  it("leaves a backup alone the caller may not use", async () => {
    mocks.assertBackupAccess.mockRejectedValue(denied());
    const res = await detailRoute.DELETE(req(), ctx({ backupId: "b1" }));
    expect(res.status).toBe(403);
    expect(mocks.assertBackupAccess).toHaveBeenCalledWith("b1", "u1");
    expect(mocks.deleteBackup).not.toHaveBeenCalled();
  });

  it("deletes one the caller may use, without asking for its server (it can be gone)", async () => {
    mocks.getServer.mockResolvedValue(null);
    const res = await detailRoute.DELETE(req(), ctx({ backupId: "b1" }));
    expect(res.status).toBe(204);
    expect(mocks.deleteBackup).toHaveBeenCalledWith("b1", "u1");
  });

  it("says where the file was left", async () => {
    mocks.deleteBackup.mockResolvedValue({ fileLeftInPlace: true, where: "removed-node" });
    const res = await detailRoute.DELETE(req(), ctx({ backupId: "b1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ fileLeftInPlace: true, where: "removed-node" });
  });
});

describe("GET /api/backups/[backupId]/analyze", () => {
  const req = () => new NextRequest("http://localhost/api/backups/b1/analyze");

  it("does not read a backup the caller may not use", async () => {
    mocks.assertBackupAccess.mockRejectedValue(denied());
    const res = await analyzeRoute.GET(req(), ctx({ backupId: "b1" }));
    expect(res.status).toBe(403);
    expect(mocks.describeBackupComponents).not.toHaveBeenCalled();
  });

  it("describes a backup the caller may use", async () => {
    mocks.describeBackupComponents.mockResolvedValue({ totalFiles: 3 });
    const res = await analyzeRoute.GET(req(), ctx({ backupId: "b1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ totalFiles: 3 });
  });
});

describe("POST /api/backups/[backupId]/restore-to/[serverId]", () => {
  const params = { backupId: "b1", serverId: "s1" };
  const req = () =>
    new NextRequest("http://localhost/api/backups/b1/restore-to/s1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ components: ["world"] }),
    });

  it("does not restore a backup the caller may not use, even into their own server", async () => {
    mocks.assertBackupAccess.mockRejectedValue(denied());

    const res = await restoreToRoute.POST(req(), ctx(params));

    expect(res.status).toBe(403);
    expect(mocks.assertServerPermission).toHaveBeenCalled();
    expect(mocks.assertBackupAccess).toHaveBeenCalledWith("b1", "u1");
    expect(mocks.restoreBackupViaWorker).not.toHaveBeenCalled();
  });

  it("queues the restore when both checks pass", async () => {
    mocks.restoreBackupViaWorker.mockResolvedValue({ _id: "job1", status: "pending" });

    const res = await restoreToRoute.POST(req(), ctx(params));

    expect(res.status).toBe(202);
    expect(mocks.restoreBackupViaWorker).toHaveBeenCalledWith("b1", "s1", ["world"], "u1");
  });
});

describe("GET /api/backups/list", () => {
  it("asks only for backups the caller may use", async () => {
    const accessFilter = { $or: [{ serverId: { $in: ["s1"] } }] };
    mocks.accessibleBackupFilter.mockResolvedValue(accessFilter);
    const chain = {
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([BACKUP]),
    };
    mocks.backupFind.mockReturnValue(chain);

    const res = await listRoute.GET(
      new NextRequest("http://localhost/api/backups/list"),
      ctx({}),
    );

    expect(res.status).toBe(200);
    expect(mocks.accessibleBackupFilter).toHaveBeenCalledWith("u1");
    expect(mocks.backupFind).toHaveBeenCalledWith({
      $and: [accessFilter, { status: "completed" }],
    });
    const json = await res.json();
    expect(json).toHaveLength(1);
    expect(json[0]).not.toHaveProperty("path");
  });
});

describe("/api/servers/[id]/backups/[backupId]", () => {
  const params = { id: "s1", backupId: "b-of-other-server" };
  const req = (method: string) =>
    new NextRequest("http://localhost/api/servers/s1/backups/b-of-other-server", { method });

  beforeEach(() => {
    mocks.assertBackupBelongsToServer.mockRejectedValue(new HttpError(404, "Backup not found"));
  });

  it("DELETE leaves a backup of another server alone", async () => {
    const res = await serverBackupRoute.DELETE(req("DELETE"), ctx(params));
    expect(res.status).toBe(404);
    expect(mocks.assertBackupBelongsToServer).toHaveBeenCalledWith("b-of-other-server", "s1");
    expect(mocks.deleteBackup).not.toHaveBeenCalled();
  });

  it("GET does not describe a backup of another server", async () => {
    const res = await serverBackupRoute.GET(req("GET"), ctx(params));
    expect(res.status).toBe(404);
    expect(mocks.describeBackupComponents).not.toHaveBeenCalled();
  });

  it("POST does not restore a backup of another server", async () => {
    const res = await serverBackupRoute.POST(req("POST"), ctx(params));
    expect(res.status).toBe(404);
    expect(mocks.restoreBackup).not.toHaveBeenCalled();
  });

  it("checks the server permission before it looks at the backup", async () => {
    mocks.assertServerPermission.mockRejectedValue(denied());
    const res = await serverBackupRoute.DELETE(req("DELETE"), ctx(params));
    expect(res.status).toBe(403);
    expect(mocks.assertBackupBelongsToServer).not.toHaveBeenCalled();
  });

  it("DELETE removes a backup of this server", async () => {
    mocks.assertBackupBelongsToServer.mockResolvedValue(BACKUP);
    const res = await serverBackupRoute.DELETE(req("DELETE"), ctx({ id: "s1", backupId: "b1" }));
    expect(res.status).toBe(204);
    expect(mocks.deleteBackup).toHaveBeenCalledWith("b1", "u1");
  });
});
