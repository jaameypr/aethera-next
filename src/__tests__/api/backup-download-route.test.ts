import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { ARCHIVE_CHANGED } from "@/lib/utils/backup-checksum";

// GET /api/backups/[id]/download: `?check=1` says whether a download may
// start, `?ticket=` names the download, and `?outcome=` says how the caller's
// download of that name ended, to its caller alone.

const session = vi.hoisted(() => ({ userId: "u1" }));
vi.mock("@/lib/auth/guards", () => ({
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    async (req: NextRequest, segment: { params: Promise<Record<string, string>> }) =>
      handler(req, { session: { userId: session.userId }, params: await segment.params }),
}));
vi.mock("@/lib/services/backup-access", () => ({ assertBackupAccess: vi.fn(async () => undefined) }));
const service = vi.hoisted(() => ({
  checkBackupDownload: vi.fn(async () => undefined),
  openBackupDownload: vi.fn(async (_id: string, _user: string, _ticket?: string) => ({
    stream: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    size: 0,
    filename: "b.tar.gz",
  })),
}));
vi.mock("@/lib/services/backup.service", () => service);

import { GET } from "@/app/api/backups/[backupId]/download/route";
import { followedDownload } from "@/lib/services/backup-download-outcome";

const TICKET = "3f8fad5b-d9cb-469f-a165-70867728950e";
const ask = (query: string) =>
  GET(new NextRequest(`http://localhost/api/backups/b1/download${query}`), { params: Promise.resolve({ backupId: "b1" }) });

/** A download of u1's under TICKET that ended because its archive changed. */
async function failedDownload() {
  const broken = new ReadableStream<Uint8Array>({ pull: (c) => c.error(new Error(ARCHIVE_CHANGED)) });
  await followedDownload(broken, "u1", TICKET).getReader().read().catch(() => {});
}

beforeEach(() => {
  session.userId = "u1";
  vi.clearAllMocks();
  globalThis.aetheraDownloadOutcomes?.clear();
});

describe("the download of a backup", () => {
  it("says how the caller's download of a ticket ended, not stored by any cache", async () => {
    await failedDownload();

    const res = await ask(`?outcome=${TICKET}`);

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ state: "failed", error: ARCHIVE_CHANGED });
    expect(service.openBackupDownload).not.toHaveBeenCalled();
  });

  it("says nothing of another user's download of the same ticket", async () => {
    await failedDownload();
    session.userId = "u2";

    expect(await (await ask(`?outcome=${TICKET}`)).json()).toEqual({ state: "unknown" });
  });

  it("refuses an outcome asked for what is not a ticket", async () => {
    const res = await ask("?outcome=../../x");

    expect(res.status).toBe(400);
    expect(service.openBackupDownload).not.toHaveBeenCalled();
  });

  it("only checks with check=1, whatever else is asked", async () => {
    const res = await ask(`?check=1&outcome=${TICKET}&ticket=${TICKET}`);

    expect(await res.json()).toEqual({ ok: true });
    expect(service.checkBackupDownload).toHaveBeenCalledWith("b1", "u1");
    expect(service.openBackupDownload).not.toHaveBeenCalled();
  });

  it("names the download by its ticket, and by none for what is not one", async () => {
    await ask(`?ticket=${TICKET}`);
    await ask("?ticket=not-a-ticket");

    expect(service.openBackupDownload.mock.calls).toEqual([
      ["b1", "u1", TICKET],
      ["b1", "u1", undefined],
    ]);
  });
});
