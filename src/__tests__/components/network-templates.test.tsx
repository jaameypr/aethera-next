// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";

// The Templates tab: what the node answers is shown as text, what is said of
// a delete and of a running transfer is true, and no refusal is in English
// words of the API's.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { NetworkTemplates } from "@/components/networks/network-templates";
import { KNOWN_TEMPLATE_CODES, templateErrorText } from "@/components/networks/template-error-text";
import { buildT, getTranslations } from "@/lib/i18n/index";

const NODE = { id: "65f0000000000000000000a1", name: "cn-1", online: true };
const T = `/api/networks/lobby/templates`;
const OF = `${T}/local/Lobby/default`;
const Q = `node=${NODE.id}`;

type Answer = { status?: number; body: unknown };
let routes: Record<string, () => Answer>;
let calls: { key: string; body?: unknown }[];

beforeEach(() => {
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  calls = [];
  routes = {
    [`GET ${T}?${Q}`]: () => ({
      body: {
        storages: [
          {
            name: "local",
            more: false,
            templates: [
              { prefix: "Lobby", name: "default", usable: true },
              { prefix: "with space", name: "<b>x</b>", usable: false },
            ],
          },
        ],
      },
    }),
    [`GET ${T}/transfer?${Q}`]: () => ({ body: { transfer: null } }),
    [`GET ${OF}/files?${Q}`]: () => ({
      body: { entries: [{ name: "server.properties", path: "server.properties", isDirectory: false, size: 1, modifiedAt: "" }], leftOut: 2 },
    }),
  };
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${url}`;
      calls.push({ key, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      const { status = 200, body } = routes[key]?.() ?? { status: 404, body: { code: "TEMPLATE_NOT_FOUND", error: "API English" } };
      return Response.json(body, { status });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Looked for before act(): inside it nothing is drawn. */
async function click(found: Promise<HTMLElement>) {
  const element = await found;
  await act(async () => fireEvent.click(element));
}
const show = (nodes = [NODE]) => render(<NetworkTemplates networkKey="lobby" nodes={nodes} />);
const openLobby = () => click(screen.findByRole("button", { name: "Open Lobby/default" }));

describe("the list", () => {
  it("shows the templates, one the panel cannot open as text only", async () => {
    show();
    const rows = await screen.findAllByTestId("template-row");
    expect(rows).toHaveLength(2);
    expect(within(rows[1]).getByText("<b>x</b>")).toBeTruthy();
    expect(within(rows[1]).queryAllByRole("button")).toEqual([]);
  });

  it("says why it did not come, in the page's words", async () => {
    routes[`GET ${T}?${Q}`] = () => ({ status: 409, body: { code: "RUNNER_TOO_OLD", error: "API English" } });
    show();
    expect((await screen.findByRole("alert")).textContent).toContain("does not know templates yet");
    expect(screen.queryByText(/API English/)).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "New template" }).disabled).toBe(true);
  });

  it("says that there is no node", () => {
    show([]);
    expect(screen.getByText("No node yet")).toBeTruthy();
    expect(calls).toEqual([]);
  });
});

describe("creating and deleting", () => {
  it("makes a template in a storage of the node, and opens it", async () => {
    routes[`POST ${T}`] = () => ({ status: 201, body: { ok: true } });
    routes[`GET ${T}/local/Arena/default/files?${Q}`] = () => ({ body: { entries: [], leftOut: 0 } });
    show();
    await screen.findAllByTestId("template-row");
    fireEvent.click(screen.getByRole("button", { name: "New template" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prefix"), { target: { value: "../up" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create" })));
    expect(within(dialog).getByRole("alert")).toBeTruthy();
    expect(calls.some((c) => c.key.startsWith("POST"))).toBe(false);
    fireEvent.change(within(dialog).getByLabelText("Prefix"), { target: { value: "Arena" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Create" })));
    expect(calls.find((c) => c.key === `POST ${T}`)?.body).toEqual({ node: NODE.id, storage: "local", prefix: "Arena", name: "default" });
    await screen.findByRole("button", { name: "All templates" });
  });

  it("says before a delete that CloudNet empties what a link leads to", async () => {
    routes[`DELETE ${OF}?${Q}`] = () => ({ status: 504, body: { code: "CLOUDNET_UNREACHABLE", error: "API English" } });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Delete Lobby/default" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("follows it and empties that folder as well");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Delete template" })));
    // Cut off after 30 s: not said as "nothing happened".
    expect(within(dialog).getByRole("alert").textContent).toContain("may still go through");
    expect(dialog.textContent).not.toContain("API English");
  });
});

describe("an opened template", () => {
  it("lists its files and says how many it cannot", async () => {
    show();
    await openLobby();
    expect(await screen.findByText("server.properties")).toBeTruthy();
    expect(screen.getByText(/^2 files have names/)).toBeTruthy();
  });

  it("is read again on demand: it may change under the page", async () => {
    show();
    await openLobby();
    await screen.findByText("server.properties");
    const reads = () => calls.filter((c) => c.key === `GET ${OF}/files?${Q}`).length;
    const before = reads();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it("asks before a zip is unpacked, and says what it does", async () => {
    show();
    await openLobby();
    const file = new File(["x"], "base.zip");
    await act(async () => fireEvent.change(screen.getByTestId("template-zip"), { target: { files: [file] } }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Unpack base.zip into Lobby/default?");
    expect(dialog.textContent).toContain("is replaced, every other file stays");
    expect(calls.some((c) => c.key.startsWith("PUT"))).toBe(false);
  });
});

describe("a large transfer of the node", () => {
  it("is said while it runs, with what it means", async () => {
    routes[`GET ${T}/transfer?${Q}`] = () => ({ body: { transfer: { kind: "unpack", template: "local/Lobby/default", since: 1 } } });
    show();
    const said = await screen.findByText("A zip is being unpacked into local/Lobby/default.");
    expect(said.closest('[role="status"]')!.textContent).toContain("may get only part of it");
  });

  it("refuses a download in the page, not as a broken file", async () => {
    routes[`GET ${OF}/download?${Q}&check=1`] = () => ({ status: 409, body: { code: "TRANSFER_BUSY", error: "API English" } });
    show();
    await click(screen.findByRole("button", { name: "Download Lobby/default as zip" }));
    expect(toast.error).toHaveBeenCalledWith("Another large transfer is running on this node. Try again when it is done.");
  });
});

describe("the texts of the refusals", () => {
  it.each(["en", "de"] as const)("are there for every code (%s)", (locale) => {
    const t = buildT(getTranslations(locale));
    for (const code of KNOWN_TEMPLATE_CODES) expect(templateErrorText(code, t), code).not.toMatch(/^networkTemplates\./);
    expect(templateErrorText("constructor", t)).toBe(t("networkTemplates.errors.generic"));
  });
});
