import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createLocalHost } from "@/host/local";
import { guardHost } from "@/host/guard";
import { createHandlers, type Handlers, type RunnerTransfersApi } from "@/host/runner/handlers";
import {
  ANSWER_SMALL_MAX_BYTES,
  answerMaxBytes,
  ORDER_RESULTS,
  ORDER_TYPES,
  orderTimeoutMs,
  TRANSFER_MAX_BYTES,
  TRANSFER_ORDER_TIMEOUT_MS,
  type OrderType,
} from "@/host/protocol/messages";
import { parseChecksum, parseFolderListing, parsePlacedFolder, parseReceivedFolder } from "@/host/protocol/results";
import { LISTING_PARTS_MAX, STAGING_PREFIX } from "@/host/paths";
import type { FolderListing, Host, ServerRef } from "@/host/types";

// A move as a node's runner takes it: fourteen orders, each with exactly its
// fields, each a call of the host's transfer group behind the guard. A
// server's folder leaves the node as a transfer and arrives on another as
// one; what a runner answers is checked by the panel field by field.

const TRANSFER = "ABCDEFGHIJKLMNOPQRSTUV";
const TRANSFER_IN = "abcdefghijklmnopqrstuv";
const MOVE = "65f0000000000000000000c3";
const SERVER: ServerRef = { id: "65f0000000000000000000a1", projectKey: "proj", identifier: "smp" };

const TRANSFER_ORDERS = [
  "transfer.markServer",
  "transfer.unmarkServer",
  "transfer.listServer",
  "transfer.sendServer",
  "transfer.receiveServer",
  "transfer.listReceived",
  "transfer.placeReceived",
  "transfer.withdrawPlaced",
  "transfer.discardReceived",
  "transfer.setAside",
  "transfer.restoreAside",
  "transfer.asideSize",
  "transfer.removeAside",
  "transfer.checksumArchive",
] as const;

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return Buffer.concat(parts);
}

/** The panel's side of transfers, in memory. */
function panelTransfers() {
  const fromPanel = new Map<string, Uint8Array>();
  const toPanel = new Map<string, Buffer>();
  const received: { id: string; options: { maxBytes: number; size?: number } }[] = [];
  const sent: { id: string; options: { maxBytes: number; size?: number } }[] = [];
  const api: RunnerTransfersApi = {
    receive(id, options) {
      received.push({ id, options });
      const bytes = fromPanel.get(id) ?? new Uint8Array();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (bytes.byteLength) controller.enqueue(bytes);
          controller.close();
        },
      });
      return { stream, done: Promise.resolve({ bytes: bytes.byteLength, sha256: "" }) };
    },
    async send(id, source, options) {
      sent.push({ id, options });
      const bytes = await bytesOf(source);
      toPanel.set(id, bytes);
      return { bytes: bytes.byteLength, sha256: "" };
    },
  };
  return { api, fromPanel, toPanel, received, sent };
}

function listingOf(overrides: Partial<FolderListing> = {}): FolderListing {
  return {
    files: 2,
    folders: 1,
    links: 0,
    others: 0,
    bytes: 10,
    digest: "a".repeat(64),
    parts: [{ name: "world", digest: "b".repeat(64) }],
    foreign: null,
    ...overrides,
  };
}

describe("the orders of a move", () => {
  it("are the fourteen calls of the transfer group, at the end of the list", () => {
    expect(ORDER_TYPES.slice(-TRANSFER_ORDERS.length)).toEqual([...TRANSFER_ORDERS]);
    for (const type of TRANSFER_ORDERS) expect(typeof ORDER_RESULTS[type]).toBe("function");
  });

  it("wait as long as each may take", () => {
    const timeouts = Object.fromEntries(TRANSFER_ORDERS.map((type) => [type, orderTimeoutMs(type as OrderType, {})]));
    const hours = (n: number) => n * 60 * 60_000;
    const minutes = (n: number) => n * 60_000;
    expect(timeouts).toEqual({
      "transfer.markServer": minutes(2),
      "transfer.unmarkServer": minutes(2),
      "transfer.listServer": hours(2),
      "transfer.sendServer": TRANSFER_ORDER_TIMEOUT_MS,
      "transfer.receiveServer": TRANSFER_ORDER_TIMEOUT_MS,
      "transfer.listReceived": hours(2),
      "transfer.placeReceived": minutes(2),
      "transfer.withdrawPlaced": minutes(30),
      "transfer.discardReceived": minutes(30),
      "transfer.setAside": minutes(2),
      "transfer.restoreAside": minutes(2),
      "transfer.asideSize": hours(2),
      "transfer.removeAside": minutes(30),
      "transfer.checksumArchive": hours(2),
    });
  });

  it("may answer a listing with every part it names, and nothing else large", () => {
    const largest = listingOf({
      parts: Array.from({ length: LISTING_PARTS_MAX }, (_, i) => ({
        name: `${"\u0001".repeat(250)}${String(i).padStart(5, "0")}`,
        digest: "c".repeat(64),
      })),
    });
    const bytes = Buffer.byteLength(JSON.stringify(largest));
    expect(answerMaxBytes("transfer.listServer")).toBeGreaterThanOrEqual(bytes);
    expect(answerMaxBytes("transfer.listReceived")).toBeGreaterThanOrEqual(bytes);
    for (const type of TRANSFER_ORDERS.filter((t) => t !== "transfer.listServer" && t !== "transfer.listReceived")) {
      expect([type, answerMaxBytes(type)]).toEqual([type, ANSWER_SMALL_MAX_BYTES]);
    }
  });
});

describe("a runner's handlers of a move", () => {
  function recordingHost() {
    const calls: { name: string; args: unknown[] }[] = [];
    const record =
      (name: string, answer: unknown = undefined) =>
      vi.fn(async (...args: unknown[]) => {
        calls.push({ name, args });
        if (name === "receiveServer") await bytesOf(args[1] as ReadableStream<Uint8Array>);
        return answer;
      });
    const transfer = {
      markServer: record("markServer"),
      unmarkServer: record("unmarkServer"),
      listServer: record("listServer", listingOf()),
      sendServer: record("sendServer", { stream: new Blob(["tar"]).stream(), size: null }),
      receiveServer: record("receiveServer", { entries: 3, bytes: 10 }),
      listReceived: record("listReceived", listingOf()),
      placeReceived: record("placeReceived", { movedAside: null }),
      withdrawPlaced: record("withdrawPlaced"),
      discardReceived: record("discardReceived"),
      setAside: record("setAside"),
      restoreAside: record("restoreAside"),
      asideSize: record("asideSize", 42),
      removeAside: record("removeAside"),
      checksumArchive: record("checksumArchive", { size: 3, sha256: "d".repeat(64) }),
    };
    return { host: { transfer } as unknown as Host, calls };
  }

  const EXACT: Record<(typeof TRANSFER_ORDERS)[number], { args: Record<string, unknown>; call: unknown[] }> = {
    "transfer.markServer": { args: { moveId: MOVE, server: SERVER }, call: [MOVE, SERVER] },
    "transfer.unmarkServer": { args: { moveId: MOVE, server: SERVER }, call: [MOVE, SERVER] },
    "transfer.listServer": { args: { server: SERVER }, call: [SERVER] },
    "transfer.sendServer": { args: { server: SERVER, transfer: TRANSFER }, call: [SERVER] },
    "transfer.receiveServer": {
      args: { moveId: MOVE, expect: { entries: 3, bytes: 10 }, transfer: TRANSFER_IN },
      call: [MOVE, expect.any(ReadableStream), { expect: { entries: 3, bytes: 10 } }],
    },
    "transfer.listReceived": { args: { moveId: MOVE }, call: [MOVE] },
    "transfer.placeReceived": { args: { moveId: MOVE, server: SERVER }, call: [MOVE, SERVER] },
    "transfer.withdrawPlaced": { args: { moveId: MOVE, server: SERVER }, call: [MOVE, SERVER] },
    "transfer.discardReceived": { args: { moveId: MOVE }, call: [MOVE] },
    "transfer.setAside": { args: { moveId: MOVE, folder: "proj-smp" }, call: [MOVE, "proj-smp"] },
    "transfer.restoreAside": { args: { moveId: MOVE, folder: "proj-smp" }, call: [MOVE, "proj-smp"] },
    "transfer.asideSize": { args: { moveId: MOVE }, call: [MOVE] },
    "transfer.removeAside": { args: { moveId: MOVE }, call: [MOVE] },
    "transfer.checksumArchive": { args: { location: `${SERVER.id}/a.tar.gz` }, call: [`${SERVER.id}/a.tar.gz`] },
  };

  it("call the host with exactly the fields of the order, and answer what it answers", async () => {
    const { host, calls } = recordingHost();
    const panel = panelTransfers();
    panel.fromPanel.set(TRANSFER_IN, new Uint8Array([1, 2, 3]));
    const handlers = createHandlers({ host, transfers: panel.api });

    for (const type of TRANSFER_ORDERS) {
      const answer = await handlers[type](EXACT[type].args);
      const last = calls[calls.length - 1];
      expect([type, last.name]).toEqual([type, type.slice("transfer.".length)]);
      expect(last.args).toEqual(EXACT[type].call);
      // What the panel takes of it.
      expect(() => ORDER_RESULTS[type](answer ?? null)).not.toThrow();
    }
    expect(calls).toHaveLength(TRANSFER_ORDERS.length);
  });

  it("refuse an order with a field more or less, before the host is asked", async () => {
    const { host, calls } = recordingHost();
    const handlers = createHandlers({ host, transfers: panelTransfers().api });
    for (const type of TRANSFER_ORDERS) {
      const { args } = EXACT[type];
      await expect(handlers[type]({ ...args, by: { panelWork: true } })).rejects.toMatchObject({ code: "REFUSED" });
      for (const key of Object.keys(args)) {
        const fewer = { ...args };
        delete fewer[key];
        await expect(handlers[type](fewer)).rejects.toMatchObject({ code: "REFUSED" });
      }
      await expect(handlers[type](null)).rejects.toMatchObject({ code: "REFUSED" });
    }
    expect(calls).toHaveLength(0);
  });

  it("refuse a transfer that is not one, before anything moves", async () => {
    const { host, calls } = recordingHost();
    const panel = panelTransfers();
    const handlers = createHandlers({ host, transfers: panel.api });
    for (const bad of ["short", "../../../../../../../x", 7, null]) {
      await expect(handlers["transfer.sendServer"]({ server: SERVER, transfer: bad })).rejects.toMatchObject({
        code: "REFUSED",
      });
      await expect(
        handlers["transfer.receiveServer"]({ moveId: MOVE, expect: { entries: 1, bytes: 1 }, transfer: bad }),
      ).rejects.toMatchObject({ code: "REFUSED" });
    }
    expect(calls).toHaveLength(0);
    expect(panel.received).toHaveLength(0);
    expect(panel.sent).toHaveLength(0);
  });

  it("send the folder as a transfer of no declared size, and receive one", async () => {
    const { host } = recordingHost();
    const panel = panelTransfers();
    panel.fromPanel.set(TRANSFER_IN, new Uint8Array([9]));
    const handlers = createHandlers({ host, transfers: panel.api });

    await handlers["transfer.sendServer"]({ server: SERVER, transfer: TRANSFER });
    expect(panel.sent).toEqual([{ id: TRANSFER, options: { maxBytes: TRANSFER_MAX_BYTES } }]);
    expect(panel.toPanel.get(TRANSFER)?.toString()).toBe("tar");

    await handlers["transfer.receiveServer"]({ moveId: MOVE, expect: { entries: 1, bytes: 1 }, transfer: TRANSFER_IN });
    expect(panel.received).toEqual([{ id: TRANSFER_IN, options: { maxBytes: TRANSFER_MAX_BYTES } }]);
  });
});

describe("a move between two runners' hosts", () => {
  let root: string;
  let source: Handlers;
  let target: Handlers;
  let panel: ReturnType<typeof panelTransfers>;

  function localHost(name: string): Host {
    const dirOf = (projectKey: string, identifier: string) => path.join(root, name, "run", `${projectKey}-${identifier}`);
    return guardHost(
      createLocalHost({
        docker: {} as never,
        storage: {
          getDataDir: () => path.join(root, name, "run"),
          getBackupDir: () => path.join(root, name, "backup"),
          getUploadDir: () => path.join(root, name, "upload"),
          getServerDataPath: dirOf,
          resolveServerDataPath: async (projectKey, identifier) => dirOf(projectKey, identifier),
          ensureServerDir: async () => {},
          deleteServerDir: async () => {},
          getServerDirSize: async () => 0,
        },
      }),
    );
  }

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-transfer-"));
    panel = panelTransfers();
    source = createHandlers({ host: localHost("a"), transfers: panel.api });
    target = createHandlers({ host: localHost("b"), transfers: panel.api });
    const dir = path.join(root, "a", "run", "proj-smp");
    await mkdir(path.join(dir, "world", "region"), { recursive: true });
    await writeFile(path.join(dir, "server.properties"), "motd=moved\n");
    await writeFile(path.join(dir, "world", "region", "r.0.0.mca"), Buffer.alloc(70_000, 7));
    await mkdir(path.join(root, "b", "run"), { recursive: true });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("is marked, arrives with the listing it left with, is put in place, and the source's folder is set aside", async () => {
    // Only a folder marked for this move is ever set aside: the mark is written first.
    expect(ORDER_RESULTS["transfer.markServer"](await source["transfer.markServer"]({ moveId: MOVE, server: SERVER }))).toBeUndefined();
    const mark = JSON.stringify({ move: MOVE, project: SERVER.projectKey, identifier: SERVER.identifier });
    expect(await readFile(path.join(root, "a", "run", "proj-smp", ".aethera-move"), "utf-8")).toBe(mark);

    const listed = parseFolderListing(await source["transfer.listServer"]({ server: SERVER }));
    expect(listed).toMatchObject({ files: 3, folders: 2, bytes: 70_000 + 11 + mark.length });

    await source["transfer.sendServer"]({ server: SERVER, transfer: TRANSFER });
    panel.fromPanel.set(TRANSFER_IN, panel.toPanel.get(TRANSFER)!);
    const expected = { entries: listed.files + listed.folders + listed.links, bytes: listed.bytes };
    const got = parseReceivedFolder(
      await target["transfer.receiveServer"]({ moveId: MOVE, expect: expected, transfer: TRANSFER_IN }),
    );
    expect(got).toEqual(expected);

    const arrived = parseFolderListing(await target["transfer.listReceived"]({ moveId: MOVE }));
    expect(arrived.digest).toBe(listed.digest);
    expect(arrived.parts).toEqual(listed.parts);

    expect(parsePlacedFolder(await target["transfer.placeReceived"]({ moveId: MOVE, server: SERVER }))).toEqual({
      movedAside: null,
    });
    expect(await readFile(path.join(root, "b", "run", "proj-smp", "server.properties"), "utf-8")).toBe("motd=moved\n");

    await source["transfer.setAside"]({ moveId: MOVE, folder: "proj-smp" });
    expect(ORDER_RESULTS["transfer.asideSize"](await source["transfer.asideSize"]({ moveId: MOVE }))).toBeGreaterThan(70_000);
    await source["transfer.removeAside"]({ moveId: MOVE });
    expect(await source["transfer.asideSize"]({ moveId: MOVE })).toBeNull();
  });

  it("takes the move's mark out of the folder put in place once the move is confirmed, and answers nothing", async () => {
    const placed = path.join(root, "b", "run", "proj-smp");
    expect(await readFile(path.join(placed, ".aethera-move"), "utf-8")).toContain(MOVE);
    // Another move's id leaves it as it is.
    await target["transfer.unmarkServer"]({ moveId: "65f0000000000000000000d6", server: SERVER });
    expect(await readFile(path.join(placed, ".aethera-move"), "utf-8")).toContain(MOVE);

    expect(ORDER_RESULTS["transfer.unmarkServer"](await target["transfer.unmarkServer"]({ moveId: MOVE, server: SERVER }))).toBeUndefined();
    await expect(readFile(path.join(placed, ".aethera-move"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(placed, "server.properties"), "utf-8")).toBe("motd=moved\n");
  });

  it("does not set aside a folder that is not the move's, nor take one out", async () => {
    const other: ServerRef = { id: "65f0000000000000000000a2", projectKey: "proj", identifier: "other" };
    const move = "65f0000000000000000000d5";
    for (const [host, name] of [
      [source, "a"],
      [target, "b"],
    ] as const) {
      const dir = path.join(root, name, "run", "proj-other");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "level.dat"), "not the move's");

      await expect(host["transfer.setAside"]({ moveId: move, folder: "proj-other" })).rejects.toMatchObject({
        code: "REFUSED",
        message: expect.stringMatching(/^The folder is not this move's: /),
      });
      await expect(host["transfer.withdrawPlaced"]({ moveId: move, server: other })).rejects.toMatchObject({
        code: "REFUSED",
        message: expect.stringMatching(/^The folder is not this move's: /),
      });
      expect(await readFile(path.join(dir, "level.dat"), "utf-8")).toBe("not the move's");
    }
  });

  it("refuses more than the source's listing said, and keeps nothing of it", async () => {
    const move = "65f0000000000000000000d4";
    await expect(
      target["transfer.receiveServer"]({ moveId: move, expect: { entries: 1, bytes: 5 }, transfer: TRANSFER_IN }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(REFUSED|TOO_LARGE)$/) });
    await expect(readFile(path.join(root, "b", "run", `${STAGING_PREFIX}${move}`))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("what a runner answers about a move", () => {
  it("is a listing with exactly its fields, each in range", () => {
    expect(parseFolderListing(listingOf())).toEqual(listingOf());
    expect(parseFolderListing(listingOf({ foreign: 3 }))).toEqual(listingOf({ foreign: 3 }));
    const { digest: _digest, ...missing } = listingOf();
    for (const bad of [
      null,
      [],
      { ...listingOf(), more: 1 },
      missing,
      listingOf({ files: -1 }),
      listingOf({ bytes: 1.5 }),
      listingOf({ folders: Number.MAX_SAFE_INTEGER + 2 }),
      listingOf({ digest: "A".repeat(64) }),
      listingOf({ digest: "a".repeat(63) }),
      listingOf({ parts: [{ name: "world", digest: "b".repeat(64), more: 1 } as never] }),
      listingOf({ parts: [{ name: "world" } as never] }),
      listingOf({ parts: [{ name: "x".repeat(256), digest: "b".repeat(64) }] }),
      listingOf({ parts: [{ name: "a/b", digest: "b".repeat(64) }] }),
      listingOf({ parts: [{ name: "..", digest: "b".repeat(64) }] }),
      listingOf({ parts: [{ name: "", digest: "b".repeat(64) }] }),
      listingOf({
        parts: [
          { name: "w", digest: "b".repeat(64) },
          { name: "w", digest: "c".repeat(64) },
        ],
      }),
      listingOf({
        parts: Array.from({ length: LISTING_PARTS_MAX + 1 }, (_, i) => ({ name: `p${i}`, digest: "b".repeat(64) })),
      }),
      listingOf({ foreign: -1 }),
      listingOf({ foreign: 4 }),
      listingOf({ foreign: "0" as never }),
    ]) {
      expect(() => parseFolderListing(bad)).toThrow();
    }
  });

  it("is what arrived, where a folder in the way went, and an archive's checksum, each with exactly its fields", () => {
    expect(parseReceivedFolder({ entries: 2, bytes: 9 })).toEqual({ entries: 2, bytes: 9 });
    for (const bad of [null, { entries: 2 }, { entries: 2, bytes: 9, more: 1 }, { entries: -1, bytes: 0 }, { entries: 0, bytes: 0.5 }]) {
      expect(() => parseReceivedFolder(bad)).toThrow();
    }

    expect(parsePlacedFolder({ movedAside: null })).toEqual({ movedAside: null });
    const aside = ".orphaned-proj-smp-2026-12-06T10-00-00-000Z";
    expect(parsePlacedFolder({ movedAside: aside })).toEqual({ movedAside: aside });
    for (const bad of [
      null,
      {},
      { movedAside: null, more: 1 },
      { movedAside: "proj-smp" },
      { movedAside: ".orphaned-../x" },
      { movedAside: `.orphaned-${"x".repeat(250)}` },
      { movedAside: 5 },
    ]) {
      expect(() => parsePlacedFolder(bad)).toThrow();
    }

    expect(parseChecksum({ size: 3, sha256: "e".repeat(64) })).toEqual({ size: 3, sha256: "e".repeat(64) });
    for (const bad of [
      null,
      { size: 3 },
      { sha256: "e".repeat(64) },
      { size: 3, sha256: "e".repeat(64), more: 1 },
      { size: -3, sha256: "e".repeat(64) },
      { size: 3, sha256: "E".repeat(64) },
      { size: 3, sha256: "e".repeat(65) },
    ]) {
      expect(() => parseChecksum(bad)).toThrow();
    }

    expect(ORDER_RESULTS["transfer.asideSize"](null)).toBeNull();
    expect(() => ORDER_RESULTS["transfer.asideSize"](-1)).toThrow();
    for (const type of [
      "transfer.markServer",
      "transfer.sendServer",
      "transfer.withdrawPlaced",
      "transfer.discardReceived",
      "transfer.setAside",
      "transfer.restoreAside",
      "transfer.removeAside",
    ] as const) {
      expect(ORDER_RESULTS[type](undefined)).toBeUndefined();
      expect(() => ORDER_RESULTS[type]({ x: 1 })).toThrow();
    }
  });
});
