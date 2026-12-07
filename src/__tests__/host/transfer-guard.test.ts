import { describe, it, expect, vi, beforeEach } from "vitest";
import { guardHost } from "@/host/guard";
import { tarBytesAtMost } from "@/host/paths";
import { TRANSFER_MAX_BYTES } from "@/host/protocol/messages";
import type { Host, HostTransfer } from "@/host/types";

// A node's runner takes the orders of a move over the network: every
// argument is checked on the node before its host acts. A move is named by
// its id, a server's folder by its plain name, an archive by where it is in
// the backup folder; what is to arrive says how much, and no more than that
// is let through.

const SERVER = { id: "65f0000000000000000000a1", projectKey: "proj", identifier: "smp" };
const MOVE = "65f0000000000000000000b2";

let inner: Host;
let transfer: HostTransfer;

function streamOf(bytes: number): ReadableStream<Uint8Array> {
  let left = bytes;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (left <= 0) return controller.close();
      const piece = Math.min(left, 64 * 1024);
      left -= piece;
      controller.enqueue(new Uint8Array(piece));
    },
  });
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<number> {
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return total;
    total += value.byteLength;
  }
}

beforeEach(() => {
  const fn = () => vi.fn(async () => undefined as never);
  transfer = {
    markServer: fn(),
    unmarkServer: fn(),
    listServer: fn(),
    sendServer: vi.fn(async () => ({ stream: streamOf(1), size: null })),
    receiveServer: vi.fn(async (_id: string, stream: ReadableStream<Uint8Array>) => ({ entries: 0, bytes: await drain(stream) })),
    listReceived: fn(),
    placeReceived: vi.fn(async () => ({ movedAside: null })),
    withdrawPlaced: fn(),
    discardReceived: fn(),
    setAside: fn(),
    restoreAside: fn(),
    asideSize: vi.fn(async () => null),
    removeAside: fn(),
    checksumArchive: vi.fn(async () => ({ size: 1, sha256: "0".repeat(64) })),
  };
  inner = { transfer } as unknown as Host;
});

const refused = { code: "REFUSED" };

describe("a guarded host's moves", () => {
  it("lets calls with arguments it takes through as they were made", async () => {
    const host = guardHost(inner).transfer;
    await host.markServer(MOVE, SERVER);
    await host.listServer(SERVER);
    await host.sendServer(SERVER, { panelWork: true });
    await host.listReceived(MOVE);
    await host.placeReceived(MOVE, SERVER);
    await host.withdrawPlaced(MOVE, SERVER);
    await host.discardReceived(MOVE);
    await host.setAside(MOVE, "proj-smp");
    await host.restoreAside(MOVE, "smp");
    await host.asideSize(MOVE);
    await host.removeAside(MOVE);
    await host.checksumArchive(`${SERVER.id}/a.tar.gz`);

    expect(transfer.markServer).toHaveBeenCalledWith(MOVE, SERVER);
    expect(transfer.listServer).toHaveBeenCalledWith(SERVER);
    expect(transfer.sendServer).toHaveBeenCalledWith(SERVER, { panelWork: true });
    expect(transfer.placeReceived).toHaveBeenCalledWith(MOVE, SERVER);
    expect(transfer.setAside).toHaveBeenCalledWith(MOVE, "proj-smp");
    expect(transfer.restoreAside).toHaveBeenCalledWith(MOVE, "smp");
    expect(transfer.removeAside).toHaveBeenCalledWith(MOVE);
    expect(transfer.checksumArchive).toHaveBeenCalledWith(`${SERVER.id}/a.tar.gz`);
  });

  it("refuses a move id that is not one", async () => {
    const host = guardHost(inner).transfer;
    for (const id of ["", "../x", "65F0000000000000000000B2", "65f0000000000000000000b", `${MOVE}0`, 1, null, { id: MOVE }]) {
      const bad = id as string;
      for (const call of [
        () => host.markServer(bad, SERVER),
        () => host.listReceived(bad),
        () => host.placeReceived(bad, SERVER),
        () => host.withdrawPlaced(bad, SERVER),
        () => host.discardReceived(bad),
        () => host.setAside(bad, "proj-smp"),
        () => host.restoreAside(bad, "proj-smp"),
        () => host.asideSize(bad),
        () => host.removeAside(bad),
        () => host.receiveServer(bad, streamOf(1), { expect: { entries: 1, bytes: 1 } }),
      ]) {
        await expect(call()).rejects.toMatchObject(refused);
      }
    }
    for (const fn of Object.values(transfer)) expect(fn).not.toHaveBeenCalled();
  });

  it("unmarks a server's folder only for a move id and a server reference that names a folder", async () => {
    const host = guardHost(inner).transfer;
    await host.unmarkServer(MOVE, SERVER);
    expect(transfer.unmarkServer).toHaveBeenCalledWith(MOVE, SERVER);

    for (const id of ["", "../x", "65F0000000000000000000B2", 1, null]) {
      await expect(host.unmarkServer(id as string, SERVER)).rejects.toMatchObject(refused);
    }
    for (const ref of [{ ...SERVER, identifier: "../x" }, { ...SERVER, projectKey: ".hidden" }, null]) {
      await expect(host.unmarkServer(MOVE, ref as typeof SERVER)).rejects.toMatchObject({ code: "INVALID_SERVER_REF" });
    }
    expect(transfer.unmarkServer).toHaveBeenCalledTimes(1);
  });

  it("refuses a folder that is not a server's: hidden, a path, or not a name", async () => {
    const host = guardHost(inner).transfer;
    for (const folder of [".aethera-move-x", ".orphaned-proj-smp-1", "..", ".", "", "a/b", "a\\b", "x\0", 5, null]) {
      await expect(host.setAside(MOVE, folder as string)).rejects.toMatchObject(refused);
      await expect(host.restoreAside(MOVE, folder as string)).rejects.toMatchObject(refused);
    }
    expect(transfer.setAside).not.toHaveBeenCalled();
    expect(transfer.restoreAside).not.toHaveBeenCalled();
  });

  it("refuses a server reference that names no folder", async () => {
    const host = guardHost(inner).transfer;
    for (const ref of [
      { ...SERVER, identifier: "../x" },
      { ...SERVER, projectKey: ".hidden" },
      { ...SERVER, identifier: "a".repeat(65) },
      null,
    ]) {
      const bad = ref as typeof SERVER;
      for (const call of [
        () => host.markServer(MOVE, bad),
        () => host.listServer(bad),
        () => host.sendServer(bad),
        () => host.placeReceived(MOVE, bad),
        () => host.withdrawPlaced(MOVE, bad),
      ]) {
        await expect(call()).rejects.toMatchObject({ code: "INVALID_SERVER_REF" });
      }
    }
    expect(transfer.markServer).not.toHaveBeenCalled();
    expect(transfer.listServer).not.toHaveBeenCalled();
    expect(transfer.placeReceived).not.toHaveBeenCalled();
  });

  it("refuses what is expected of a receive unless it is two whole numbers in range", async () => {
    const host = guardHost(inner).transfer;
    for (const expected of [
      undefined,
      null,
      [],
      { entries: 1 },
      { bytes: 1 },
      { entries: 1, bytes: 1, more: 1 },
      { entries: -1, bytes: 1 },
      { entries: 1.5, bytes: 1 },
      { entries: 10_000_001, bytes: 1 },
      { entries: 1, bytes: TRANSFER_MAX_BYTES + 1 },
      { entries: "1", bytes: 1 },
      { entries: 1, bytes: Number.NaN },
    ]) {
      const stream = streamOf(1);
      await expect(
        host.receiveServer(MOVE, stream, { expect: expected as { entries: number; bytes: number } }),
      ).rejects.toMatchObject(refused);
      // Let go of: nothing of it is read.
      await expect(stream.getReader().read()).resolves.toMatchObject({ done: true });
    }
    await expect(host.receiveServer(MOVE, streamOf(1), { expect: { entries: 1, bytes: 1 }, more: 1 } as never)).rejects.toMatchObject(refused);
    await expect(host.receiveServer(MOVE, "bytes" as never, { expect: { entries: 1, bytes: 1 } })).rejects.toMatchObject(refused);
    expect(transfer.receiveServer).not.toHaveBeenCalled();
  });

  it("lets through no more of what arrives than a tar of the expected folder can hold", async () => {
    const host = guardHost(inner).transfer;
    const expected = { entries: 2, bytes: 1000 };
    const cap = tarBytesAtMost(expected);

    await expect(host.receiveServer(MOVE, streamOf(cap), { expect: expected })).resolves.toEqual({ entries: 0, bytes: cap });
    await expect(host.receiveServer(MOVE, streamOf(cap + 1), { expect: expected })).rejects.toMatchObject({
      code: "TOO_LARGE",
    });
    expect(transfer.receiveServer).toHaveBeenCalledWith(MOVE, expect.any(ReadableStream), { expect: expected });
  });

  it("refuses an archive that is not where backups are", async () => {
    const host = guardHost(inner).transfer;
    for (const location of ["../x.tar.gz", "/etc/passwd", `${SERVER.id}/.hidden.tar.gz`, `${SERVER.id}/a/b.tar.gz`, "x/a.tar.gz", 7]) {
      await expect(host.checksumArchive(location as string)).rejects.toMatchObject(refused);
    }
    expect(transfer.checksumArchive).not.toHaveBeenCalled();
  });
});
