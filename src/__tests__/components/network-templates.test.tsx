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
const upload = vi.hoisted(() => ({ as: null as null | ((...a: unknown[]) => Promise<unknown>) }));
vi.mock("@/lib/utils/server-upload", async (original) => {
  const real = await original<typeof import("@/lib/utils/server-upload")>();
  return { ...real, uploadTo: (...a: Parameters<typeof real.uploadTo>) => (upload.as ? upload.as(...a) : real.uploadTo(...a)) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), dismiss: vi.fn() } }));

import { NetworkTemplates } from "@/components/networks/network-templates";
import { KNOWN_TEMPLATE_CODES, templateErrorText } from "@/components/networks/template-error-text";
import { buildT, getTranslations } from "@/lib/i18n/index";
import { UploadError } from "@/lib/utils/upload-chunked";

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
  Element.prototype.scrollIntoView ??= () => {};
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
  upload.as = null;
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

  it("says before a delete that one with a link stays, and then which link it is", async () => {
    const links = ["local/templates/Lobby/default/<b>world</b>", "local/templates/Lobby/default/x"];
    let body: Record<string, unknown> = { code: "TEMPLATE_HAS_LINKS", error: "API English", node: "cn-1", links, more: true };
    routes[`DELETE ${OF}?${Q}`] = () => ({ status: 409, body });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Delete Lobby/default" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("it deletes nothing and names the link");
    const remove = () => act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Delete template" })));
    await remove();
    const said = within(dialog).getByRole("alert").textContent;
    expect(said).toContain(`On cn-1 the template holds links: ${links[0]}, ${links[1]}, …`);
    expect(said).not.toContain("API English");
    body = { code: "TEMPLATE_LINKS_UNKNOWN", node: "cn-1" };
    await remove();
    expect(within(dialog).getByRole("alert").textContent).toContain("cn-1 could not say whether the template holds links");
    // Nothing a proxy or an older panel answers puts a gap in the text's place.
    body = { code: "TEMPLATE_HAS_LINKS", links: "x" };
    await remove();
    expect(within(dialog).getByRole("alert").textContent).not.toMatch(/[{}]|undefined/);
  });

  it("does not say after a delete was cut off that nothing happened", async () => {
    routes[`DELETE ${OF}?${Q}`] = () => ({ status: 504, body: { code: "CLOUDNET_UNREACHABLE", error: "API English" } });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Delete Lobby/default" }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Delete template" })));
    // Cut off after 30 s: not said as "nothing happened".
    expect(within(dialog).getByRole("alert").textContent).toContain("may still go through");
    expect(dialog.textContent).not.toContain("API English");
  });
});

describe("a network with several nodes", () => {
  const OTHER = { id: "65f0000000000000000000a2", name: "cn-2", online: true };
  const AWAY = { id: "65f0000000000000000000a3", name: "cn-3", online: false };
  const COPY = `POST ${OF}/copy?${Q}`;
  const copyOf = (dialog: HTMLElement) => within(dialog).getByRole("button", { name: "Replace on the other nodes" });

  it("says whose templates these are, and what the others have after a change; nothing is copied by itself", async () => {
    routes[`POST ${OF}/files?${Q}`] = () => ({ status: 201, body: { ok: true } });
    show([NODE, OTHER, AWAY]);
    expect(screen.getByText(/You are looking at those of cn-1\.$/)).toBeTruthy();
    await openLobby();
    await screen.findByText("server.properties");
    expect(screen.queryByTestId("template-behind")).toBeNull();
    await click(screen.findByRole("button", { name: "New folder" }));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "worlds" } });
    await click(screen.findByRole("button", { name: "Create" }));
    const behind = await screen.findByTestId("template-behind");
    expect(behind.textContent).toContain("Lobby/default was changed on cn-1. The other nodes still have the old files.");
    expect(calls.some((c) => c.key.includes("/copy"))).toBe(false);

    routes[COPY] = () => ({ body: { nodes: ["cn-2"], away: ["cn-3"] } });
    await act(async () => fireEvent.click(within(behind).getByRole("button", { name: "Copy to the other nodes" })));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("files that are only there are deleted");
    expect(dialog.textContent).toContain("A node that is away gets nothing, also not when it comes back");
    expect(within(dialog).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["cn-2", "cn-3 (offline)"]);
    await act(async () => fireEvent.click(copyOf(dialog)));
    expect(calls.filter((c) => c.key === COPY)).toHaveLength(1);
    expect(toast.success).toHaveBeenCalledWith("Lobby/default is on its way to cn-2. A large template takes a moment.");
    // Still said of the one it did not reach.
    expect(screen.getByTestId("template-behind").textContent).toContain("Not reached: cn-3.");

    routes[COPY] = () => ({ body: { nodes: ["cn-2", "cn-3"], away: [] } });
    await act(async () => fireEvent.click(within(screen.getByTestId("template-behind")).getByRole("button")));
    await act(async () => fireEvent.click(copyOf(screen.getByRole("dialog"))));
    expect(screen.queryByTestId("template-behind")).toBeNull();
  });

  it("says no more of a change on another node once a copy has replaced it there", async () => {
    const other = `node=${OTHER.id}`;
    routes[`GET ${T}?${other}`] = routes[`GET ${T}?${Q}`];
    routes[`GET ${T}/transfer?${other}`] = routes[`GET ${T}/transfer?${Q}`];
    for (const q of [Q, other]) {
      routes[`GET ${OF}/files?${q}`] = () => ({ body: { entries: [], leftOut: 0 } });
      routes[`POST ${OF}/files?${q}`] = () => ({ status: 201, body: { ok: true } });
    }
    routes[`POST ${OF}/copy?${Q}`] = () => ({ body: { nodes: ["cn-2"], away: [] } });
    show([NODE, OTHER]);
    for (const name of ["cn-1", "cn-2"]) {
      if (name === "cn-2") {
        await act(async () => fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" }));
        await click(screen.findByRole("option", { name }));
      }
      await openLobby();
      await click(screen.findByRole("button", { name: "New folder" }));
      fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "worlds" } });
      await click(screen.findByRole("button", { name: "Create" }));
      await screen.findByText(new RegExp(`was changed on ${name}`));
    }
    expect(screen.getAllByTestId("template-behind")).toHaveLength(2);
    await act(async () => fireEvent.click(within(screen.getAllByTestId("template-behind")[0]).getByRole("button")));
    await act(async () => fireEvent.click(copyOf(screen.getByRole("dialog"))));
    expect(screen.queryAllByTestId("template-behind")).toEqual([]);
  });

  it("offers the copy of a template that was not changed here too, and says why it did not go out", async () => {
    routes[COPY] = () => ({ status: 409, body: { code: "NO_OTHER_NODE", error: "API English" } });
    show([NODE, OTHER]);
    await openLobby();
    await click(screen.findByRole("button", { name: "Copy to the other nodes" }));
    const dialog = screen.getByRole("dialog");
    await act(async () => fireEvent.click(copyOf(dialog)));
    expect(within(dialog).getByRole("alert").textContent).toContain("nothing was copied");
    expect(dialog.textContent).not.toContain("API English");
  });

  it("is told that a delete is on this node only", async () => {
    show([NODE, OTHER]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete Lobby/default" }));
    expect((await screen.findByRole("dialog")).textContent).toContain("Only the copy on cn-1 is deleted");
  });

  it("is not spoken of where there is one, nor for a storage all nodes share", async () => {
    show();
    await openLobby();
    await screen.findByText("server.properties");
    expect(screen.queryByRole("button", { name: "Copy to the other nodes" })).toBeNull();
    expect(screen.queryByText(/own copy of the templates/)).toBeNull();
    cleanup();
    routes[`GET ${T}?${Q}`] = () => ({ body: { storages: [{ name: "s3", more: false, templates: [{ prefix: "Lobby", name: "default", usable: true }] }] } });
    routes[`GET ${T}/s3/Lobby/default/files?${Q}`] = () => ({ body: { entries: [], leftOut: 0 } });
    show([NODE, OTHER]);
    await openLobby();
    expect(await screen.findByText("Unpack a zip")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy to the other nodes" })).toBeNull();
  });
});

describe("an opened template", () => {
  it("says that a plugin there is code", async () => {
    show();
    await openLobby();
    expect(await screen.findByText(/runs as code on the node.*in every service of the game mode/)).toBeTruthy();
  });

  it("lists its files and says how many it cannot", async () => {
    show();
    await openLobby();
    expect(await screen.findByText("server.properties")).toBeTruthy();
    expect(screen.getByText(/names the panel cannot open: 2\./)).toBeTruthy();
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

describe("a zip on its way", () => {
  it("has the same percent in its text and in its bar, and goes up with its name", async () => {
    type Told = { onProgress: (p: { percent: number }) => void; onJobAccepted: () => void; onFinishing: (job: { progress: number }) => void };
    let told!: Told;
    let end!: (job: unknown) => void;
    upload.as = vi.fn((...a: unknown[]) => {
      told = a[4] as Told;
      return new Promise((done) => (end = done));
    });
    show([NODE, { id: "65f0000000000000000000a2", name: "cn-2", online: true }]);
    await openLobby();
    const file = new File(["x"], "base.zip");
    await act(async () => fireEvent.change(screen.getByTestId("template-zip"), { target: { files: [file] } }));
    await click(screen.findByRole("button", { name: "Unpack" }));
    expect(vi.mocked(upload.as!).mock.calls[0].slice(1, 4)).toEqual([file, "template-zip", { name: "base.zip" }]);

    const bar = () => screen.getByRole("progressbar", { name: "base.zip" }).getAttribute("aria-valuenow");
    await act(async () => told.onProgress({ percent: 40 }));
    expect([bar(), screen.getByTitle("base.zip").textContent]).toEqual(["20", expect.stringContaining("20 %")]);
    await act(async () => {
      told.onJobAccepted();
      told.onFinishing({ progress: 50 });
    });
    expect([bar(), screen.getByTitle("base.zip").textContent]).toEqual(["75", expect.stringContaining("75 %")]);

    await act(async () => end({ result: { files: 3 } }));
    expect(toast.success).toHaveBeenCalledWith("base.zip was unpacked. Files: 3");
    expect(screen.getByTestId("template-behind")).toBeTruthy();
  });

  it("that stopped at the panel's full disk goes on as it was when the user says so", async () => {
    type Told = { goOn?: string; onStarted: (id: string) => void };
    upload.as = vi.fn(async (...a: unknown[]) => {
      const told = a[4] as Told;
      told.onStarted("u-1");
      if (told.goOn === "u-1") return { result: { files: 3 } };
      throw new UploadError("refused", "API English", 507, "DISK_FULL", { kept: true, keptBytes: 1 });
    });
    show();
    await openLobby();
    const file = new File(["x"], "base.zip");
    await act(async () => fireEvent.change(screen.getByTestId("template-zip"), { target: { files: [file] } }));
    await click(screen.findByRole("button", { name: "Unpack" }));
    const [said, options] = vi.mocked(toast.error).mock.lastCall as unknown as [string, { action: { onClick: (e: { preventDefault(): void }) => void } }];
    expect(said).toContain("The disk is full");
    await act(async () => options.action.onClick({ preventDefault() {} }));
    expect(vi.mocked(upload.as!).mock.calls[1].slice(1, 4)).toEqual([file, "template-zip", { name: "base.zip" }]);
    expect(toast.success).toHaveBeenCalledWith("base.zip was unpacked. Files: 3");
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
