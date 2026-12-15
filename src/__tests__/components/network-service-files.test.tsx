// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ServiceView } from "@/lib/networks/service-types";

// The Files tab of a static service (#60): its folder one level at a time,
// what is not shown is said, and a refusal is in the page's words.

const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("sonner", () => ({ toast }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }), usePathname: () => "/" }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

import { ServiceFrame } from "@/components/networks/services/service-frame";
import { ServiceFiles } from "@/components/networks/services/service-files";
import { serviceFileSource } from "@/components/networks/services/service-file-source";
import { FileChangedError, FileNotOpenedError } from "@/components/files/file-source";
import { buildT, getTranslations } from "@/lib/i18n/index";
import { networkPermissionsOf } from "@/lib/networks/permissions";

const S = "/api/networks/hub/services/Survival-1";
const SERVICE = {
  name: "Survival-1",
  task: "Survival",
  kind: "server",
  static: true,
  listed: true,
  uniqueId: "s1",
  phase: "stopped",
  node: { id: "n1", name: "cn1", connected: true },
  players: null,
  maxPlayers: null,
  motd: null,
  startedAt: null,
  cpuPercent: null,
  memory: null,
  port: null,
  minServices: 0,
} as ServiceView;
const entry = (name: string, isDirectory = false, at = "") => ({
  name,
  path: at + name,
  isDirectory,
  size: isDirectory ? 0 : 12,
  modifiedAt: "2026-12-14T10:00:00.000Z",
});

let routes: Record<string, () => { status?: number; body?: unknown }>;
let calls: { key: string; body: unknown }[];

beforeEach(() => {
  vi.clearAllMocks();
  calls = [];
  routes = {
    [`GET ${S}`]: () => ({ body: { readAt: 1, stale: false, problem: null, bridge: true, service: SERVICE } }),
    [`GET ${S}/files?folder=`]: () => ({ body: { entries: [entry("world", true), entry("server.properties")], truncated: false } }),
    [`GET ${S}/files?folder=world`]: () => ({ body: { entries: [entry("level.dat", false, "world/")], truncated: true } }),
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
      const { status = 200, body = {} } = routes[key]?.() ?? { status: 500, body: { error: "API English" } };
      return Response.json(body, { status });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const t = buildT(getTranslations("en"));
const show = () =>
  render(
    <ServiceFrame networkKey="hub" name="Survival-1" permissions={[...networkPermissionsOf("manager")]}>
      <ServiceFiles />
    </ServiceFrame>,
  );

describe("the Files tab", () => {
  it("shows the folder, and says that CloudNet's own is not in it", async () => {
    show();
    expect((await screen.findAllByText("server.properties")).length).toBeGreaterThan(0);
    expect(screen.getByText(/\.wrapper/).textContent).toContain("is not shown");
    // A folder is read when it is opened, not before.
    expect(calls.some((c) => c.key.includes("folder=world"))).toBe(false);
  });

  it("says where the service's backups are, when those are not on the node these files are on", async () => {
    routes["GET /api/networks/hub/backups?service=Survival-1"] = () => ({
      body: { backups: [], more: false, rule: { keep: null, days: null }, problems: [], elsewhere: [{ service: "Survival-1", node: "cn1", backupsOn: ["cn0"] }] },
    });
    show();
    expect((await screen.findByText(/the files on cn1, where Survival-1 is now/)).textContent).toContain("cn0");
  });

  it("says when a folder holds more than is shown", async () => {
    show();
    const folder = (await screen.findAllByText("world"))[0];
    await act(async () => void fireEvent.click(folder));
    expect(await screen.findByText(/world holds more than is shown: only the first 1 entries/)).toBeTruthy();
  });

  it("says why the files did not come, in the page's words", async () => {
    routes[`GET ${S}/files?folder=`] = () => ({ status: 409, body: { code: "FILES_HELPER_MISSING", error: "API English" } });
    show();
    expect((await screen.findByRole("alert")).textContent).toContain("--role cloudnet --update");
    expect(screen.queryByText(/API English/)).toBeNull();
  });

  it("asks before it downloads all, and says why not", async () => {
    routes[`GET ${S}/files/download?path=&check=1`] = () => ({ status: 503, body: { code: "HOST_UNREACHABLE", error: "API English" } });
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    show();
    // Looked for before act(): inside it nothing is drawn.
    const all = await screen.findByRole("button", { name: "Download all files" });
    await act(async () => void fireEvent.click(all));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("The node is offline")));
    expect(clicked).not.toHaveBeenCalled();
    clicked.mockRestore();
  });
});

describe("the file manager's source for a service", () => {
  const source = () => serviceFileSource({ networkKey: "hub", service: "Survival-1" }, t, 0, () => {});

  it("sends the version the edit began with, and tells a file changed meanwhile as that", async () => {
    routes[`PUT ${S}/files`] = () => ({ status: 409, body: { code: "FILE_CHANGED" } });
    await expect(source().write("a.txt", "x", "v1")).rejects.toBeInstanceOf(FileChangedError);
    expect(calls.at(-1)?.body).toEqual({ path: "a.txt", content: "x", seen: "v1" });
  });

  it("offers what the editor does not take as a download", async () => {
    for (const [code, reason] of [["NOT_TEXT", "not-text"], ["TOO_LARGE", "too-large"]] as const) {
      routes[`GET ${S}/files?path=a.jar`] = () => ({ status: 409, body: { code } });
      await expect(source().read("a.jar")).rejects.toMatchObject({ reason });
      await expect(source().read("a.jar")).rejects.toBeInstanceOf(FileNotOpenedError);
    }
  });

  it("puts odd signs into the address as such, not as part of it", async () => {
    await source().remove("a&path=b#c.txt", false).catch(() => {});
    expect(calls.at(-1)?.key).toBe(`DELETE ${S}/files?path=a%26path%3Db%23c.txt`);
  });

  it("makes folders and moves", async () => {
    routes[`POST ${S}/files`] = () => ({ status: 200, body: { ok: true } });
    await source().makeFolder?.("maps/new");
    await source().move?.("a.txt", "maps/a.txt");
    expect(calls.map((c) => c.body)).toEqual([{ folder: "maps/new" }, { from: "a.txt", to: "maps/a.txt" }]);
  });

  it("says nothing of the API's English where it does not know the code", async () => {
    await expect(source().remove("a", true)).rejects.toThrow(t("networkFiles.errors.generic"));
  });
});
