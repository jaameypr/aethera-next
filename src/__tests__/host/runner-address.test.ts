import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { generateKeyPair } from "@/host/protocol/keys";
import {
  answerMaxBytes,
  INTERNAL_PANEL_URL,
  isOrderType,
  isPanelUrl,
  isRunnerPanelUrl,
  openAnnouncement,
  ORDER_RESULTS,
  ORDER_TIMEOUT_MS,
  orderTimeoutMs,
  signAnnouncement,
  signOrder,
} from "@/host/protocol/messages";
import { OrderHandler } from "@/host/runner/orders";
import { loadState, saveState, StateStore, type RunnerState } from "@/host/runner/state";
import type { Host } from "@/host/types";

// Moving the panel (stage 7), as the runner sees it: the addresses it may
// talk to, the other addresses it keeps, and the order that announces one.
// An announced address is kept to try when the current one stops answering;
// the runner does not switch to it there and then.

const PANEL = "https://panel.test";
const NODE = "65f0000000000000000000a1";
const SESSION = "session-1";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-address-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the addresses a runner talks to", () => {
  it("are https, and of plain http only the panel's own address in its Docker network", () => {
    expect(INTERNAL_PANEL_URL).toBe("http://aethera-app:3000");
    expect(isRunnerPanelUrl("https://panel.example.com")).toBe(true);
    expect(isRunnerPanelUrl("https://panel.example.com:8443/aethera")).toBe(true);
    expect(isRunnerPanelUrl(INTERNAL_PANEL_URL)).toBe(true);
  });

  it.each([
    "http://aethera-app:3001",
    "http://other:3000",
    "http://aethera-app:3000/x",
    "http://aethera-app:3000/",
    "http://aethera-app:3000?x=1",
    "http://user@aethera-app:3000",
    "http://user:secret@aethera-app:3000",
    "http://aethera-app",
    "http://panel.example.com",
    "https://user:secret@panel.example.com",
    "https://panel.example.com/#x",
    "not an address",
  ])("do not include %s", (url) => {
    expect(isRunnerPanelUrl(url)).toBe(false);
  });

  it.each([undefined, null, 42, {}, ["https://panel.example.com"]])("do not include %j", (value) => {
    expect(isRunnerPanelUrl(value)).toBe(false);
  });

  it("leave enrollment and announcements https only", () => {
    expect(isPanelUrl(INTERNAL_PANEL_URL)).toBe(false);
    const panel = generateKeyPair();
    const signed = signAnnouncement(panel.privateKeyPem, { url: INTERNAL_PANEL_URL, generation: 1, issuedAt: 1 });
    expect(() => openAnnouncement(signed, panel.publicKey)).toThrow(/https/i);
  });
});

describe("the order that announces a new address", () => {
  it("is on the list, answers nothing and waits the usual time", () => {
    expect(isOrderType("node.announce")).toBe(true);
    expect(ORDER_RESULTS["node.announce"](undefined)).toBeUndefined();
    expect(() => ORDER_RESULTS["node.announce"]({ url: "https://x.test" })).toThrow();
    expect(orderTimeoutMs("node.announce", {})).toBe(ORDER_TIMEOUT_MS);
    expect(answerMaxBytes("node.announce")).toBe(64 * 1024);
  });
});

const STATE: RunnerState = {
  nodeId: NODE,
  nodeName: "n",
  panelUrl: PANEL,
  panelPublicKey: generateKeyPair().publicKey,
  panelId: "x",
  highestGeneration: 2,
  enrolledAt: new Date(0).toISOString(),
};

describe("the runner's state", () => {
  it("of before, with no other addresses, still loads", async () => {
    await writeFile(path.join(dir, "state.json"), JSON.stringify(STATE));
    const loaded = await loadState(dir);
    expect(loaded).toEqual(STATE);
    expect(loaded?.otherUrls).toBeUndefined();
  });

  it("keeps up to four other addresses, the panel's internal one among them", async () => {
    const others = ["https://a.test", INTERNAL_PANEL_URL, "https://c.test/aethera", "https://d.test"];
    await saveState(dir, { ...STATE, otherUrls: others });
    expect((await loadState(dir))?.otherUrls).toEqual(others);
    await saveState(dir, { ...STATE, otherUrls: [] });
    expect((await loadState(dir))?.otherUrls).toEqual([]);
  });

  it("may have the panel's internal address as its own", async () => {
    await saveState(dir, { ...STATE, panelUrl: INTERNAL_PANEL_URL, otherUrls: [PANEL] });
    expect((await loadState(dir))?.panelUrl).toBe(INTERNAL_PANEL_URL);
  });

  it.each([
    ["more than four other addresses", { otherUrls: ["https://a.test", "https://b.test", "https://c.test", "https://d.test", "https://e.test"] }],
    ["an other address twice", { otherUrls: ["https://a.test", "https://a.test"] }],
    ["its own address among the others", { otherUrls: ["https://a.test", PANEL] }],
    ["an other address in plain http", { otherUrls: ["http://other:3000"] }],
    ["an other address that is no text", { otherUrls: [42] }],
    ["other addresses that are no list", { otherUrls: "https://a.test" }],
    ["an address of its own in plain http", { panelUrl: "http://panel.test" }],
    ["an address of its own on another internal port", { panelUrl: "http://aethera-app:3001" }],
  ])("with %s is refused", async (_what, change) => {
    const bad = { ...STATE, ...change } as unknown as RunnerState;
    await expect(saveState(dir, bad)).rejects.toThrow(/not a runner state/i);
    await writeFile(path.join(dir, "state.json"), JSON.stringify(bad));
    await expect(loadState(dir)).rejects.toThrow(/damaged/i);
  });
});

describe("a node.announce order", () => {
  const panel = generateKeyPair();
  let nextId = 1;
  let store: StateStore;
  let handler: OrderHandler;
  const state = () => loadState(dir);

  beforeEach(async () => {
    const initial: RunnerState = {
      ...STATE,
      panelPublicKey: panel.publicKey,
      lastAnnouncement: { generation: 2, issuedAt: 100 },
    };
    await saveState(dir, initial);
    store = new StateStore(dir, initial);
    handler = new OrderHandler({
      nodeId: NODE,
      panelPublicKey: panel.publicKey,
      store,
      ownSession: (id) => id === SESSION,
      host: {} as Host,
    });
  });

  const order = (args: unknown, generation = 2) =>
    signOrder(panel.privateKeyPem, {
      id: nextId++,
      type: "node.announce",
      args,
      nodeId: NODE,
      generation,
      issuedAt: Date.now(),
      session: SESSION,
    });
  const announce = (url: string, generation: number, issuedAt: number, key = panel.privateKeyPem) =>
    handler.handle(order({ announcement: signAnnouncement(key, { url, generation, issuedAt }) }));

  it("keeps the new address as another one to try, and does not switch to it", async () => {
    const answer = await announce("https://new.panel.test", 2, 101);
    expect(answer).toMatchObject({ ok: true });
    expect(answer?.result).toBeUndefined();
    const saved = await state();
    expect(saved).toMatchObject({
      panelUrl: PANEL,
      otherUrls: ["https://new.panel.test"],
      highestGeneration: 2,
      lastAnnouncement: { generation: 2, issuedAt: 101 },
    });
    expect(store.state).toEqual(saved);
  });

  it("does not raise the generation it holds the current panel to", async () => {
    // The new panel may come with a higher generation; until the runner
    // switches, the panel it talks to (generation 2) is still served.
    expect(await announce("https://new.panel.test", 3, 5)).toMatchObject({ ok: true });
    expect(await state()).toMatchObject({
      panelUrl: PANEL,
      otherUrls: ["https://new.panel.test"],
      highestGeneration: 2,
      lastAnnouncement: { generation: 3, issuedAt: 5 },
    });
    expect(await handler.handle(signOrder(panel.privateKeyPem, {
      id: nextId++,
      type: "node.version",
      args: {},
      nodeId: NODE,
      generation: 2,
      issuedAt: Date.now(),
      session: SESSION,
    }))).toMatchObject({ ok: true });
  });

  it("puts the newest address first, keeps each once, and four at most", async () => {
    let at = 200;
    for (const name of ["a", "b", "c", "d", "e", "b"]) {
      expect(await announce(`https://${name}.panel.test`, 2, at++)).toMatchObject({ ok: true });
    }
    expect((await state())?.otherUrls).toEqual([
      "https://b.panel.test",
      "https://e.panel.test",
      "https://d.panel.test",
      "https://c.panel.test",
    ]);
  });

  it("only notes an announcement of the address it talks to", async () => {
    await store.update((s) => ({ ...s, otherUrls: ["https://a.panel.test"] }));
    expect(await announce(PANEL, 2, 150)).toMatchObject({ ok: true });
    expect(await state()).toMatchObject({
      panelUrl: PANEL,
      otherUrls: ["https://a.panel.test"],
      lastAnnouncement: { generation: 2, issuedAt: 150 },
    });
  });

  it.each([
    ["signed by another key", () => announce("https://evil.test", 9, 500, generateKeyPair().privateKeyPem)],
    ["not newer than the last one taken", () => announce("https://new.panel.test", 2, 100)],
    ["older than the last one taken", () => announce("https://new.panel.test", 2, 99)],
    ["of a generation lower than the highest seen", () => announce("https://old.panel.test", 1, 500)],
    ["of an address that is not https", () => announce(INTERNAL_PANEL_URL, 2, 500)],
    ["that is no announcement", () => handler.handle(order({ announcement: { announcement: "x", sig: "y" } }))],
    [
      "with a field more",
      () =>
        handler.handle(
          order({
            announcement: signAnnouncement(panel.privateKeyPem, { url: "https://new.panel.test", generation: 2, issuedAt: 500 }),
            switchNow: true,
          }),
        ),
    ],
  ])("is refused when %s, and changes nothing", async (_what, send) => {
    const before = await state();
    expect(await send()).toMatchObject({ ok: false, error: { code: "REFUSED" } });
    const after = await state();
    expect({ ...after, lastOrder: undefined }).toEqual({ ...before, lastOrder: undefined });
    expect(after?.otherUrls).toBeUndefined();
  });
});
