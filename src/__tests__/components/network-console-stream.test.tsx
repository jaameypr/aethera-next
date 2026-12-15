// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { FakeEventSource } from "../lib/fake-event-source";

// The console on the page's real stream: what happens when the server ends
// it, refuses it, or the login under it runs out. The server is played here,
// by a stand-in for the browser's EventSource and one for fetch.

const locale = vi.hoisted(() => ({ value: "en" as "en" | "de" }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const made = { en: i18n.buildT(i18n.getTranslations("en")), de: i18n.buildT(i18n.getTranslations("de")) };
  return { useLocale: () => ({ locale: locale.value, t: made[locale.value] }) };
});

import { NetworkConsole } from "@/components/networks/network-console";

const NODES = [
  { id: "n1", name: "cn1", online: true },
  { id: "n2", name: "cn2", online: true },
];
const TEN_MINUTES = 10 * 60_000;

const sources = () => FakeEventSource.instances;
const latest = () => sources()[sources().length - 1];
const fetched = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const answer = (status: number, body: unknown = null) =>
  ({ ok: status < 400, status, json: async () => body }) as Response;

/** Lets `ms` pass, with everything that follows from it. */
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/** What the server does. */
const server = (does: () => void) => act(async () => does());
const show = (nodes = NODES.slice(0, 1)) =>
  render(<NetworkConsole networkKey="lobby" nodes={nodes} userId="u1" canManageNodes />);
const rows = (at: HTMLElement = document.body) => [...within(at).getByRole("log").children].map((row) => row.textContent);
const status = () => screen.queryByRole("status")?.textContent ?? "";
const input = () => screen.getByRole<HTMLInputElement>("textbox");
const connectAgain = () => fireEvent.click(screen.getByRole("button", { name: "Connect again" }));

/** A console whose stream is open and has shown these lines for a while. */
async function watching(lines = ["a", "b"], nodes?: typeof NODES) {
  const view = show(nodes);
  await server(() => {
    latest().open();
    latest().emit("snapshot", { lines });
  });
  await pass(20_000);
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  locale.value = "en";
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", fetched);
  fetched.mockReset().mockImplementation(async () => answer(200));
  window.sessionStorage?.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a login that ends", () => {
  it("is not seen while the session goes on: the page is back in a second, with no line twice", async () => {
    await watching();
    await server(() => latest().emit("end", { reason: "login" }));
    expect(screen.getByText("Live")).toBeTruthy();
    await pass(1_000);
    expect(sources()).toHaveLength(2);
    expect(screen.getByText("Live")).toBeTruthy();
    expect(input().disabled).toBe(false);
    await server(() => {
      latest().open();
      latest().emit("snapshot", { lines: ["a", "b", "c"] });
    });
    expect(screen.getByText("Live")).toBeTruthy();
    expect(status()).toBe("");
    expect(rows()).toEqual(["a", "b", "c"]);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("stops the console when the session is over too, and says so", async () => {
    fetched.mockImplementation(async () => answer(401, { error: "Unauthorized" }));
    await watching();
    await server(() => latest().emit("end", { reason: "login" }));
    await pass(1_000);
    await server(() => latest().refuse());
    expect(status()).toMatch(/Your login has ended/);
    expect(input().disabled).toBe(true);
    await pass(TEN_MINUTES);
    expect(sources()).toHaveLength(2);
    expect(fetched).toHaveBeenCalledTimes(1);
    // Signed in again in another tab: goes on from here.
    connectAgain();
    expect(sources()).toHaveLength(3);
    await server(() => {
      latest().open();
      latest().emit("snapshot", { lines: ["b", "c"] });
    });
    expect(screen.getByText("Live")).toBeTruthy();
    expect(rows()).toEqual(["a", "b", "c"]);
    expect(input().disabled).toBe(false);
  });
});

describe("a connection that is lost", () => {
  it("is told when it takes longer than a moment, and is tried again for as long as it takes", async () => {
    fetched.mockImplementation(async () => answer(502));
    await watching();
    await server(() => latest().emit("error"));
    expect(screen.getByText("Live")).toBeTruthy();
    await pass(1_000);
    await server(() => latest().refuse());
    await pass(2_000);
    expect(screen.getByText("Connecting…")).toBeTruthy();
    for (let i = 0; i < 8; i++) {
      const before = sources().length;
      await server(() => latest().refuse());
      await pass(10_000);
      expect(sources().length).toBe(before + 1);
    }
    await server(() => {
      latest().open();
      latest().emit("snapshot", { lines: ["b"] });
    });
    expect(screen.getByText("Live")).toBeTruthy();
    expect(rows()).toEqual(["a", "b"]);
  });
});

describe("a node that is removed or revoked", () => {
  it.each([
    ["while its console is open", async () => server(() => latest().emit("end", { reason: "node" }))],
    [
      "while the page connects again",
      async () => {
        fetched.mockImplementation(async () => answer(404, { error: "Node not found", code: "NODE_NOT_FOUND" }));
        await server(() => latest().emit("error"));
        await pass(1_000);
        await server(() => latest().refuse());
      },
    ],
  ])("ends its own console alone, with its own words (%s)", async (_when, happens) => {
    await watching(["from cn1"], NODES);
    await happens();
    expect(status()).toMatch(/removed from this network or revoked/);
    expect(status()).not.toMatch(/access/);
    expect(rows()).toEqual(["from cn1"]);
    expect(input().disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Connect again" })).toBeNull();
    const before = sources().length;
    await pass(TEN_MINUTES);
    expect(sources()).toHaveLength(before);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "n2" } });
    expect(latest().url).toContain("node=n2");
    await server(() => {
      latest().open();
      latest().emit("snapshot", { lines: ["from cn2"] });
    });
    expect(screen.getByText("Live")).toBeTruthy();
    expect(rows()).toEqual(["from cn2"]);
    expect(input().disabled).toBe(false);
  });
});

describe("a stream that the panel refuses", () => {
  it.each([
    [403, "NETWORK_FORBIDDEN"],
    [404, "NETWORK_NOT_FOUND"],
  ])("for want of the right (%i): every node's console ends", async (code, name) => {
    fetched.mockImplementation(async () => answer(code, { error: "RAW", code: name }));
    show(NODES);
    await server(() => latest().refuse());
    expect(status()).toMatch(/You no longer have access/);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "n2" } });
    expect(status()).toMatch(/You no longer have access/);
    await pass(TEN_MINUTES);
    expect(sources()).toHaveLength(1);
  });

  it.each([[400], [403], [404], [429]])("with any other %i: says so and stops, until it is asked to go on", async (code) => {
    fetched.mockImplementation(async () => answer(code, { error: "RAW" }));
    show();
    await server(() => latest().refuse());
    expect(status()).toContain(`(${code})`);
    expect(status()).not.toContain("RAW");
    await pass(TEN_MINUTES);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    expect(sources()).toHaveLength(1);
    connectAgain();
    expect(sources()).toHaveLength(2);
    expect(status()).toBe("");
  });
});

describe("one tab too many", () => {
  it("stops the oldest for good, with a way to go on there", async () => {
    await watching();
    await server(() => latest().emit("end", { reason: "replaced" }));
    expect(status()).toMatch(/open in too many tabs/);
    await pass(TEN_MINUTES);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    expect(sources()).toHaveLength(1);
    // Commands go on: only the output is not followed here.
    expect(input().disabled).toBe(false);
    connectAgain();
    expect(sources()).toHaveLength(2);
  });

  it("starts no fight: of eleven tabs one is stopped, and then nothing changes any more", async () => {
    // The panel's rule (console-streams.ts): ten at most, a new one ends the oldest.
    const open: FakeEventSource[] = [];
    FakeEventSource.onNew = (source) =>
      queueMicrotask(() => {
        source.open();
        source.emit("snapshot", { lines: ["x"] });
        open.push(source);
        if (open.length > 10) open.shift()!.emit("end", { reason: "replaced" });
      });
    for (let i = 0; i < 11; i++) {
      show();
      await pass(100);
    }
    await pass(TEN_MINUTES);
    expect(sources()).toHaveLength(11);
    expect(screen.getAllByText(/open in too many tabs/)).toHaveLength(1);
    expect(screen.getAllByText("Live")).toHaveLength(10);
  });
});

describe("in German", () => {
  it("is the whole console: the state, the refusals, and what CloudNet said behind a German label", async () => {
    locale.value = "de";
    show();
    expect(input().placeholder).toMatch(/^Gib einen Befehl ein/);
    await server(() => {
      latest().open();
      latest().emit("state", { reachable: false, code: "REST_AUTH_FAILED" });
    });
    expect(status()).toMatch(/CloudNet nimmt die Anmeldung des Runners nicht an/);

    const said: [number, object, RegExp][] = [
      [503, { code: "MAINTENANCE", error: "RAW" }, /Das Panel ist in Wartung/],
      [429, { code: "COMMAND_LIMIT", error: "RAW" }, /Zu viele Befehle/],
      [400, { code: "REFUSED", error: "RAW" }, /Der Runner des Nodes hat den Befehl nicht angenommen/],
      [502, { code: "CLOUDNET_ANSWER", error: "RAW", answered: { status: 500, said: "boom" } }, /^CloudNet hat mit einem Fehler geantwortet \(500\): boom$/],
      [503, { code: "SOMETHING_NEW", error: "RAW" }, /^Der Befehl konnte nicht gesendet werden \(SOMETHING_NEW\)\.$/],
    ];
    for (const [code, body, text] of said) {
      fetched.mockImplementation(async () => answer(code, body));
      fireEvent.change(input(), { target: { value: "tasks list" } });
      await act(async () => void fireEvent.submit(input().form!));
      expect(rows().at(-1)).toMatch(text);
    }
    expect(document.body.textContent).not.toContain("RAW");

    await server(() => latest().emit("end", { reason: "node" }));
    expect(status()).toMatch(/aus diesem Netzwerk entfernt oder widerrufen/);
  });
});
