// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";

// The backups of a server on a node, as the pages show them: each with the
// host it is on, a download, and its actions held back while its node is
// away. On this machine alone, the pages look as before.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
}));
vi.mock("@/components/backups/import-backup-dialog", () => ({ ImportBackupDialog: () => null }));
vi.mock("@/components/backups/restore-backup-dialog", () => ({ RestoreBackupDialog: () => null }));

import { ServerBackupsTab } from "@/components/servers/ServerBackupsTab";
import { AllBackupsList } from "@/components/backups/all-backups-list";
import { BackupSelector } from "@/components/backups/backup-selector";

const USER = "65f00000000000000000aaaa";
const BERLIN = { name: "berlin", reachable: true, removed: false };
const AWAY = { ...BERLIN, reachable: false };
const GONE = { name: "berlin", reachable: false, removed: true };

function backup(id: string, node: typeof BERLIN | null, more: Record<string, unknown> = {}) {
  return {
    _id: id,
    serverId: "s1",
    serverName: "Survival",
    name: id,
    filename: `${id}.tar.gz`,
    size: 2048,
    components: ["world"],
    status: "completed",
    strategy: "sync",
    createdAt: "2026-11-01T10:00:00.000Z",
    createdBy: USER,
    node,
    ...more,
  };
}

let listed: unknown[] = [];
let checkAnswer: Response | null = null;
let deleteAnswer: Response | null = null;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (init?.method === "DELETE") return deleteAnswer ?? new Response(null, { status: 204 });
  if (url === "/api/backups/capabilities") return Response.json({ async: true, sharing: true });
  if (url === "/api/backups/list") return Response.json(listed);
  if (url.endsWith("/backups")) return Response.json(listed);
  if (url.endsWith("/download?check=1")) return checkAnswer ?? Response.json({ ok: true });
  return new Response(null, { status: 404 });
});

let clicked: string[] = [];
/** A download's link: the archive, with the ticket the page asks about afterwards. */
const downloadOf = (id: string) => expect.stringMatching(new RegExp(`^/api/backups/${id}/download\\?ticket=[0-9a-f-]{36}$`));
beforeEach(() => {
  listed = [];
  checkAnswer = null;
  deleteAnswer = null;
  clicked = [];
  fetchMock.mockClear();
  for (const fn of Object.values(toast)) fn.mockReset();
  refresh.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this.getAttribute("href") ?? "");
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const button = (scope: HTMLElement, name: string) => within(scope).getByRole("button", { name }) as HTMLButtonElement;

async function tabWith(backups: unknown[], props: { node?: { name: string } | null; hostReachable?: boolean } = {}) {
  listed = backups;
  render(<ServerBackupsTab serverId="s1" serverName="Survival" {...props} />);
  const rows = await screen.findAllByTestId("backup-row");
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/backups/capabilities"));
  return rows;
}

describe("the backups tab of a server on a node", () => {
  it("names the node of each backup, offers its download, and no async module", async () => {
    const [row] = await tabWith([backup("b1", BERLIN)], { node: { name: "berlin" }, hostReachable: true });

    expect(within(row).getByText("Node berlin")).toBeTruthy();
    for (const name of ["Download", "Restore", "Delete", "Share (Paperview)"]) expect(button(row, name).disabled).toBe(false);
    await waitFor(() => expect(screen.getByText("Paperview sharing active")).toBeTruthy());
    expect(screen.queryByText("Async backups active")).toBeNull();
    expect((screen.getByRole("button", { name: /Create Backup/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps the backups listed while the node is away, holds back every action and says why", async () => {
    const [row] = await tabWith([backup("b1", AWAY)], { node: { name: "berlin" }, hostReachable: false });

    for (const name of ["Download", "Restore", "Delete", "Share (Paperview)"]) expect(button(row, name).disabled).toBe(true);
    expect(within(row).getByText(/Node berlin cannot be reached/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /Create Backup/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("lets only the record go of a backup whose node was removed", async () => {
    const [row] = await tabWith([backup("b1", GONE)], { node: { name: "berlin" }, hostReachable: false });

    for (const name of ["Download", "Restore", "Share (Paperview)"]) expect(button(row, name).disabled).toBe(true);
    expect(button(row, "Delete").disabled).toBe(false);
    expect(within(row).getByText(/Node berlin was removed/)).toBeTruthy();
  });

  it("downloads only after asking whether it may, and says why not", async () => {
    const [row] = await tabWith([backup("b1", BERLIN)], { node: { name: "berlin" }, hostReachable: true });

    checkAnswer = Response.json({ error: "You have 2 downloads open already" }, { status: 400 });
    fireEvent.click(button(row, "Download"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You have 2 downloads open already"));
    expect(clicked).toEqual([]);

    checkAnswer = null;
    fireEvent.click(button(row, "Download"));
    await waitFor(() => expect(clicked).toEqual([downloadOf("b1")]));
    expect(fetchMock).toHaveBeenCalledWith("/api/backups/b1/download?check=1");
  });
});

describe("deleting a backup", () => {
  it("says why it was refused, as the panel answers", async () => {
    const [row] = await tabWith([backup("b1", BERLIN)], { node: { name: "berlin" }, hostReachable: true });

    deleteAnswer = Response.json({ error: "The node the backup is on cannot be reached" }, { status: 503 });
    fireEvent.click(button(row, "Delete"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The node the backup is on cannot be reached"));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says where a file was left: on a removed node, or outside the backup folder", async () => {
    const [row] = await tabWith([backup("b1", GONE)], { node: { name: "berlin" }, hostReachable: false });

    deleteAnswer = Response.json({ fileLeftInPlace: true, where: "removed-node", message: "x" });
    fireEvent.click(button(row, "Delete"));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/node that was removed/)));

    deleteAnswer = Response.json({ fileLeftInPlace: true, where: "outside", message: "x" });
    fireEvent.click(button(row, "Delete"));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/outside the backup folder/)));
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("the backups tab of a server on this machine", () => {
  it("looks as before when no backup is on a node, with a download added", async () => {
    const [row] = await tabWith([backup("b1", null)]);

    expect(within(row).queryByText("This machine")).toBeNull();
    expect(within(row).queryByText(/^Node /)).toBeNull();
    await waitFor(() => expect(screen.getByText("Async backups active")).toBeTruthy());
    expect(button(row, "Download").disabled).toBe(false);
  });

  it("names the host of each backup once one is on a node", async () => {
    const [here, there] = await tabWith([backup("b1", null), backup("b2", BERLIN)]);

    expect(within(here).getByText("This machine")).toBeTruthy();
    expect(within(there).getByText("Node berlin")).toBeTruthy();
  });
});

describe("the backup library", () => {
  it("names the host of each backup once one is on a node, and holds back what needs an away node", async () => {
    render(<AllBackupsList backups={[backup("b1", null), backup("b2", AWAY)] as never} currentUserId={USER} />);
    const [here, there] = screen.getAllByTestId("backup-row");
    await waitFor(() => expect(screen.getByText("Paperview sharing active")).toBeTruthy());

    expect(within(here).getByText("This machine")).toBeTruthy();
    expect(within(there).getByText("Node berlin")).toBeTruthy();
    expect(within(there).getByText(/Node berlin cannot be reached/)).toBeTruthy();
    expect(button(here, "Download").disabled).toBe(false);
    expect(button(here, "Share (Paperview)").disabled).toBe(false);
    expect(button(there, "Download").disabled).toBe(true);
    expect(button(there, "Share (Paperview)").disabled).toBe(true);
  });

  it("downloads a backup after asking whether it may", async () => {
    render(<AllBackupsList backups={[backup("b2", BERLIN)] as never} currentUserId={USER} />);
    fireEvent.click(button(screen.getByTestId("backup-row"), "Download"));
    await waitFor(() => expect(clicked).toEqual([downloadOf("b2")]));
  });

  const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => String(url));

  it("deletes a backup of a deleted server, after asking, and says it can be the last copy", async () => {
    render(
      <AllBackupsList
        backups={[backup("b1", null, { serverName: "Deleted server", serverDeleted: true }), backup("b2", null)] as never}
        currentUserId={USER}
      />,
    );
    fireEvent.click(button(screen.getAllByTestId("backup-row")[0], "Delete"));

    const question = screen.getByRole("dialog");
    expect(within(question).getByText(/b1\.tar\.gz is deleted and cannot be brought back/)).toBeTruthy();
    expect(within(question).getByText(/last copy of its world/)).toBeTruthy();
    expect(deletes()).toEqual([]);

    fireEvent.click(button(question, "Delete"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Backup deleted"));
    expect(deletes()).toEqual(["/api/backups/b1"]);
    expect(screen.getAllByTestId("backup-row")).toHaveLength(1);
    expect(screen.queryByText("b1.tar.gz")).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("deletes nothing when the question is cancelled", () => {
    render(<AllBackupsList backups={[backup("b1", null)] as never} currentUserId={USER} />);
    fireEvent.click(button(screen.getByTestId("backup-row"), "Delete"));
    expect(screen.queryByText(/last copy of its world/)).toBeNull();
    fireEvent.click(button(screen.getByRole("dialog"), "Cancel"));
    expect(deletes()).toEqual([]);
    expect(screen.getAllByTestId("backup-row")).toHaveLength(1);
  });

  it("keeps a backup that could not be deleted, and says why", async () => {
    deleteAnswer = Response.json({ error: "Permission denied" }, { status: 403 });
    render(<AllBackupsList backups={[backup("b1", null)] as never} currentUserId={USER} />);
    fireEvent.click(button(screen.getByTestId("backup-row"), "Delete"));
    fireEvent.click(button(screen.getByRole("dialog"), "Delete"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Permission denied"));
    expect(screen.getAllByTestId("backup-row")).toHaveLength(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("holds the delete back while the node is away, and lets only the entry go once it was removed", () => {
    render(<AllBackupsList backups={[backup("b1", AWAY), backup("b2", GONE)] as never} currentUserId={USER} />);
    const [away, gone] = screen.getAllByTestId("backup-row");
    expect(button(away, "Delete").disabled).toBe(true);
    fireEvent.click(button(gone, "Delete"));
    expect(within(screen.getByRole("dialog")).getByText(/Only the entry here is removed/)).toBeTruthy();
  });

  it("looks as before without nodes", () => {
    render(<AllBackupsList backups={[backup("b1", null)] as never} currentUserId={USER} />);
    expect(screen.queryByText("This machine")).toBeNull();
  });
});

describe("the backup picker of the server wizards", () => {
  async function picker(backups: unknown[]) {
    listed = backups;
    const picked = vi.fn();
    render(<BackupSelector selection={null} onSelectionChange={picked} />);
    fireEvent.click(screen.getByRole("button", { name: /Existing backup/i }));
    await screen.findByText("b1.tar.gz");
    return picked;
  }

  it("names the host of each backup once one is on a node, and does not offer one whose node is away", async () => {
    const picked = await picker([backup("b1", BERLIN), backup("b2", AWAY), backup("b3", null)]);

    const row = (name: string) => screen.getByText(name).closest("button") as HTMLButtonElement;
    expect(within(row("b1.tar.gz")).getByText("Node berlin")).toBeTruthy();
    expect(within(row("b3.tar.gz")).getByText("This machine")).toBeTruthy();
    expect(row("b2.tar.gz").disabled).toBe(true);
    expect(within(row("b2.tar.gz")).getByText(/Node berlin cannot be reached/)).toBeTruthy();

    fireEvent.click(row("b2.tar.gz"));
    expect(picked).not.toHaveBeenCalled();
    fireEvent.click(row("b1.tar.gz"));
    expect(picked).toHaveBeenCalledWith(expect.objectContaining({ backupId: "b1" }));
  });

  it("looks as before without nodes", async () => {
    await picker([backup("b1", null)]);
    expect(screen.queryByText("This machine")).toBeNull();
  });
});
