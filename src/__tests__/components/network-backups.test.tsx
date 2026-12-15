// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import type { BackupRow, BackupsAnswer } from "@/lib/networks/network-backup-types";
import type { ServiceView } from "@/lib/networks/service-types";

// The Backups tab (#61), of a network and of one static service: what a
// backup is and what became of it, the questions before a restore and a
// delete, and the rule for who may change the network's settings.

const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("sonner", () => ({ toast }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }), usePathname: () => "/networks/hub/services/Survival-1/backups" }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

import { NetworkBackups, ServiceBackups } from "@/components/networks/services/network-backups";
import { ServiceFrame } from "@/components/networks/services/service-frame";
import { KNOWN_DISK_CODES, backupErrorText, fileErrorText } from "@/components/networks/services/disk-error-text";
import { buildT, getTranslations } from "@/lib/i18n/index";
import { networkPermissionsOf } from "@/lib/networks/permissions";

const B = "/api/networks/hub/backups";
const S = "/api/networks/hub/services";
const ID = "65f0000000000000000000b1";

const backup = (over: Partial<BackupRow> = {}): BackupRow => ({
  id: ID,
  service: "Survival-1",
  state: "ready",
  error: null,
  size: 3 * 1024 * 1024,
  bytes: 9 * 1024 * 1024,
  skipped: 0,
  cut: 0,
  saved: "saved",
  createdAt: "2026-12-14T10:00:00.000Z",
  createdBy: "alice",
  node: { name: "cn1", reachable: true, removed: false },
  restore: null,
  ...over,
});
const service = (over: Partial<ServiceView> = {}) => ({
  name: "Survival-1",
  task: "Survival",
  kind: "server",
  static: true,
  listed: true,
  uniqueId: "s1",
  phase: "running",
  node: { id: "n1", name: "cn1", connected: true },
  players: 0,
  maxPlayers: 20,
  motd: null,
  startedAt: 1,
  cpuPercent: 1,
  memory: null,
  port: 1,
  minServices: 1,
  ...over,
}) as ServiceView;
const FACTS = { readAt: 1, stale: false, problem: null, bridge: true };

let answer: BackupsAnswer;
let services: ServiceView[];
let routes: Record<string, () => { status?: number; body?: unknown }>;
let calls: { key: string; body: unknown }[];

beforeEach(() => {
  vi.clearAllMocks();
  answer = { backups: [backup()], more: false, rule: { keep: null, days: null }, problems: [], elsewhere: [] };
  services = [service(), service({ name: "Lobby-1", task: "Lobby", static: false })];
  calls = [];
  routes = {
    [`GET ${B}`]: () => ({ body: answer }),
    [`GET ${B}?service=Survival-1`]: () => ({ body: answer }),
    [`GET ${S}`]: () => ({ body: { ...FACTS, services } }),
    [`GET ${S}/Survival-1`]: () => ({ body: { ...FACTS, service: services[0] } }),
  };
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

const asked = (start: string) => calls.filter((c) => c.key.startsWith(start));
const show = async (canSetRule = false) => {
  render(<NetworkBackups networkKey="hub" canSetRule={canSetRule} />);
  return screen.findAllByTestId("backup-row");
};
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const button = (inside: ReturnType<typeof within>, name: RegExp) => inside.getByRole("button", { name }) as HTMLButtonElement;

describe("the list", () => {
  it("says what each backup is, with its service as a link to its own backups", async () => {
    const [row] = await show();
    expect(within(row).getByRole("link", { name: "Survival-1" }).getAttribute("href")).toBe("/networks/hub/services/Survival-1/backups");
    expect(row.textContent).toContain("Ready");
    expect(row.textContent).toContain("3 MB");
    expect(row.textContent).toContain("Node cn1");
    expect(row.textContent).toContain("by alice");
  });

  it("says of one whose world may not have been saved that the last minutes may be missing", async () => {
    answer.backups = [backup({ saved: "unconfirmed", skipped: 2 })];
    const [row] = await show();
    expect(row.textContent).toContain("did not confirm that it saved the world");
    expect(row.textContent).toContain("2 links or special files are not in it");
    expect(row.textContent).not.toContain("changed while they were read");
  });

  it("says one as one", async () => {
    answer.backups = [backup({ skipped: 1 })];
    answer.rule = { keep: 1, days: 1 };
    const [row] = await show();
    expect(row.textContent).toContain("One link or special file is not in it.");
    expect(screen.getByText("The newest backups of each service are kept, at most 1, and for one day at most.")).toBeTruthy();
  });

  it("says of a node that is away no more than that", async () => {
    answer.problems = [{ node: "cn1", code: "NODE_OFFLINE" }];
    await show();
    expect(screen.getByText("cn1 cannot say which backups it has: It is not connected right now.")).toBeTruthy();
  });

  it("tells files that were cut short from links that are not in it", async () => {
    answer.backups = [backup({ cut: 3 })];
    const [row] = await show();
    expect(row.textContent).toContain("Files that changed while they were read: 3");
    expect(row.textContent).not.toContain("links or special files");
  });

  it("says what the node gave up on after a restore, and what to do about it", async () => {
    const at = "2026-12-15T10:00:00.000Z";
    answer.backups = [backup({ restore: { state: "done", at, started: false, error: null, left: { start: true, maintenance: "Survival" } } })];
    const [row] = await show();
    expect(row.textContent).toContain("Start it yourself");
    expect(row.textContent).toContain("tasks task Survival set maintenance false");
  });

  it("names a service that is on another node now than its backups", async () => {
    answer.elsewhere = [{ service: "Survival-1", node: "cn2", backupsOn: ["cn0", "cn1"] }];
    await show();
    expect(screen.getByText(/Survival-1 is on cn2 now/).textContent).toContain("cn0, cn1");
  });

  it("offers nothing but the delete for one that failed or is gone, and says why", async () => {
    answer.backups = [backup({ state: "failed", error: "NO_DISK_ROOM" }), backup({ id: `${ID.slice(0, -1)}2`, state: "missing" })];
    const rows = await show();
    for (const row of rows) expect(within(row).getAllByRole("button").map((b) => b.getAttribute("aria-label")?.slice(0, 6))).toEqual(["Delete"]);
    expect(rows[0].textContent).toContain("not enough free space");
    expect(rows[1].textContent).toContain("not on its node any more");
  });

  it("takes nothing from a node that is away, and only the record from one that was removed", async () => {
    answer.backups = [
      backup({ node: { name: "cn1", reachable: false, removed: false } }),
      backup({ id: `${ID.slice(0, -1)}2`, node: { name: "cn0", reachable: false, removed: true } }),
      // Whatever the record says it was at: that node is at nothing any more.
      backup({ id: `${ID.slice(0, -1)}3`, state: "creating", node: { name: "cn0", reachable: false, removed: true } }),
    ];
    const [away, removed, stuck] = await show();
    expect(button(within(stuck), /^Delete/).disabled).toBe(false);
    expect((await screen.findByRole<HTMLButtonElement>("button", { name: "Create backup" })).disabled).toBe(false);
    expect(within(away).getAllByRole<HTMLButtonElement>("button").map((b) => b.disabled)).toEqual([true, true, true]);
    expect(within(removed).getAllByRole<HTMLButtonElement>("button").map((b) => b.disabled)).toEqual([true, true, false]);
    await click(button(within(removed), /^Delete/));
    expect(screen.getByRole("dialog").textContent).toContain("Only the entry here is removed");
  });

  it("says what became of a restore: a service that did not stop, and one nobody saw the end of", async () => {
    const at = "2026-12-15T10:00:00.000Z";
    answer.backups = [
      backup({ restore: { state: "failed", at, started: null, error: "BACKUP_BUSY", left: null } }),
      backup({ id: `${ID.slice(0, -1)}2`, restore: { state: "unknown", at, started: null, error: null, left: null } }),
      backup({ id: `${ID.slice(0, -1)}3`, restore: { state: "running", at, started: null, error: null, left: null } }),
    ];
    const [failed, unknown, running] = await show();
    expect(failed.textContent).toContain("did not stop in time");
    expect(unknown.textContent).toContain("Look at the service before you try again");
    expect(running.textContent).toContain("Being restored");
    expect(button(within(running), /^Delete/).disabled).toBe(true);
    expect(button(within(running), /^Restore/).disabled).toBe(true);
  });

  it("names a node that cannot say what it has, in the page's words", async () => {
    answer.problems = [{ node: "cn2", code: "FILES_HELPER_MISSING" }];
    await show();
    expect(screen.getByText(/cn2 cannot say which backups it has/).textContent).toContain("--role cloudnet --update");
  });
});

describe("making one", () => {
  it("offers the static services only, and starts a backup of the chosen one", async () => {
    answer.backups = [];
    routes[`POST ${S}/Survival-1/backups`] = () => ({ status: 202, body: { id: ID } });
    render(<NetworkBackups networkKey="hub" canSetRule={false} />);
    const create = await screen.findByRole("button", { name: "Create backup" });
    expect(screen.getByRole("combobox", { name: "Service" }).textContent).toBe("Survival-1");
    await click(create);
    expect(asked("POST")).toHaveLength(1);
    expect(toast.success).toHaveBeenCalledWith("The backup of Survival-1 was started");
    // Asked again at once, so the new one is seen.
    expect(asked(`GET ${B}`).length).toBeGreaterThan(1);
  });

  it("offers none while one of this service is made, or its node is away", async () => {
    answer.backups = [backup({ state: "creating" })];
    await show();
    expect((await screen.findByRole<HTMLButtonElement>("button", { name: "Create backup" })).disabled).toBe(true);
    cleanup();
    answer.backups = [backup()];
    services = [service({ node: { id: "n1", name: "cn1", connected: false } })];
    await show();
    expect((await screen.findByRole<HTMLButtonElement>("button", { name: "Create backup" })).disabled).toBe(true);
  });

  it("says that there is nothing to back up in a network without a static service", async () => {
    answer.backups = [];
    services = [service({ static: false })];
    render(<NetworkBackups networkKey="hub" canSetRule={false} />);
    expect(await screen.findByText(/has no static service/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create backup" })).toBeNull();
  });

  it("says why not, and never in the API's words", async () => {
    routes[`POST ${S}/Survival-1/backups`] = () => ({ status: 409, body: { code: "RUNNER_TOO_OLD", error: "API English" } });
    await show();
    await click(await screen.findByRole("button", { name: "Create backup" }));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Admin → Nodes"));
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining("API English"));
  });
});

describe("restoring and deleting", () => {
  it("asks before a restore, and says that the game mode is in maintenance where CloudNet keeps some running", async () => {
    routes[`POST ${B}/${ID}/restore`] = () => ({ status: 202, body: { ok: true } });
    const [row] = await show();
    await screen.findByRole("button", { name: "Create backup" });
    await click(button(within(row), /^Restore/));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("is gone");
    expect(dialog.textContent).toContain("Survival is in maintenance until this is done");
    expect(asked("POST")).toEqual([]);
    await click(within(dialog).getByRole("button", { name: "Restore" }));
    expect(asked("POST").map((c) => c.key)).toEqual([`POST ${B}/${ID}/restore`]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says in the question that the server did not confirm this one, and only then", async () => {
    answer.backups = [backup({ saved: "unconfirmed" }), backup({ id: `${ID.slice(0, -1)}2` })];
    const rows = await show();
    for (const [row, said] of [[rows[0], true], [rows[1], false]] as const) {
      await click(button(within(row), /^Restore/));
      expect(screen.getByRole("dialog").textContent?.includes("did not confirm that it saved the world")).toBe(said);
      await click(screen.getByRole("button", { name: "Cancel" }));
    }
  });

  it("says nothing of a maintenance where there is none", async () => {
    services = [service({ minServices: 0 })];
    const [row] = await show();
    await screen.findByRole("button", { name: "Create backup" });
    await click(button(within(row), /^Restore/));
    expect(screen.getByRole("dialog").textContent).not.toContain("maintenance");
  });

  it("asks before a delete, and says of a refused one that the backup is in use", async () => {
    routes[`DELETE ${B}/${ID}`] = () => ({ status: 409, body: { code: "BACKUP_BUSY", error: "API English" } });
    const [row] = await show();
    await click(button(within(row), /^Delete/));
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(toast.error).toHaveBeenCalledWith("This backup is being made, restored or downloaded.");
  });

  it("asks whether a download may start, and says why not", async () => {
    routes[`GET ${B}/${ID}/download?check=1`] = () => ({ status: 409, body: { code: "BACKUP_NOT_READY", error: "API English" } });
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const [row] = await show();
    await click(button(within(row), /^Download/));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("not whole"));
    expect(clicked).not.toHaveBeenCalled();
    routes[`GET ${B}/${ID}/download?check=1`] = () => ({ body: { ok: true } });
    await click(button(within(row), /^Download/));
    expect(clicked).toHaveBeenCalledTimes(1);
    clicked.mockRestore();
  });
});

describe("what is kept", () => {
  it("is said to everyone, and changed only by who may change the settings", async () => {
    answer.rule = { keep: 5, days: 30 };
    await show();
    expect(screen.getByText("The newest backups of each service are kept, at most 5, and for 30 days at most.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("takes whole numbers in their range, and an empty field as no limit", async () => {
    answer.rule = { keep: 5, days: null };
    routes[`PUT ${B}`] = () => ({ body: { keep: null, days: 14 } });
    await show(true);
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
    expect(save.disabled).toBe(true);
    const keep = screen.getByLabelText("Backups per service");
    fireEvent.change(keep, { target: { value: "0" } });
    expect(screen.getByText(/whole number from 1 to 500/)).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.change(keep, { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Days"), { target: { value: "14" } });
    await click(save);
    expect(asked("PUT")).toEqual([{ key: `PUT ${B}`, body: { keep: null, days: 14 } }]);
    expect(toast.success).toHaveBeenCalled();
  });
});

describe("the tab of one service", () => {
  it("asks for its backups alone and offers no choice of a service", async () => {
    render(
      <ServiceFrame networkKey="hub" name="Survival-1" permissions={[...networkPermissionsOf("manager")]}>
        <ServiceBackups />
      </ServiceFrame>,
    );
    await screen.findAllByTestId("backup-row");
    expect(asked(`GET ${B}`).every((c) => c.key.endsWith("?service=Survival-1"))).toBe(true);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole("link", { name: "Backups" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Files" })).toBeTruthy();
  });
});

describe("the texts of the refusals", () => {
  it.each(["en", "de"] as const)("are there for every code (%s)", (locale) => {
    const t = buildT(getTranslations(locale));
    expect(KNOWN_DISK_CODES.length).toBeGreaterThan(25);
    for (const code of KNOWN_DISK_CODES) {
      expect(backupErrorText(code, t), code).not.toMatch(/^network(Files|Backups)\./);
      expect(fileErrorText(code, t), code).not.toMatch(/^network(Files|Backups)\./);
    }
    expect(backupErrorText("constructor", t)).toBe(t("networkBackups.errors.generic"));
  });
});
