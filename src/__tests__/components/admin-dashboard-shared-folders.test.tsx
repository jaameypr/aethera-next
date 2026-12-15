// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import { AdminDashboardClient } from "@/components/admin/admin-dashboard";

// Admin → System: servers of one host that share a folder name (from before
// the panel refused that) are listed with what to do about them: which one
// to keep, how the others get a folder of their own, and that a move is not
// the way (it takes the folder from the servers that stay). A server without
// its folder key is listed too, with the server that holds the key.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

vi.mock("@/components/admin/SystemMetricsCharts", () => ({ default: () => null }));
vi.mock("@/components/ui/animated-counter", () => ({
  AnimatedCounter: ({ value }: { value: number }) => <span>{value}</span>,
}));

const DATA = {
  docker: null,
  memory: { total: 8 * 2 ** 30, free: 4 * 2 ** 30, used: 4 * 2 ** 30 },
  containers: [],
  containerCount: { total: 0, running: 0 },
};

const server = (projectKey: string, identifier: string, running = false) => ({
  name: `${identifier} server`,
  label: `${projectKey}/${identifier}`,
  href: `/projects/${projectKey}/servers/id-${projectKey}-${identifier}`,
  running,
});

afterEach(() => cleanup());

describe("the card of shared folder names", () => {
  it("is not there when no folder name is shared", () => {
    render(<AdminDashboardClient data={DATA} canMovePanel sharedFolders={[]} />);
    expect(screen.queryByTestId("shared-folders-card")).toBeNull();
  });

  it("lists each shared name with its host and its servers, and says nothing was renamed", () => {
    render(
      <AdminDashboardClient
        data={DATA}
        canMovePanel
        sharedFolders={[
          { hostName: null, folder: "a-b-c", servers: [server("a", "b-c", true), server("a-b", "c")] },
          { hostName: "node-one", folder: "x-y-z", servers: [server("x", "y-z"), server("x-y", "z")] },
        ]}
      />,
    );

    const card = screen.getByTestId("shared-folders-card");
    expect(within(card).getByText("Servers that share a folder name")).toBeTruthy();
    expect(within(card).getByText(/Nothing was renamed/)).toBeTruthy();
    const rows = within(card).getAllByTestId("shared-folder-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("a-b-c");
    expect(rows[0].textContent).toContain("This machine");
    expect(rows[0].textContent).toContain("a/b-c");
    expect(rows[0].textContent).toContain("a-b/c");
    expect(rows[1].textContent).toContain("node-one");
  });

  it("links each server, says which one runs now, and says which one to keep and what to do with the others", () => {
    render(
      <AdminDashboardClient
        data={DATA}
        canMovePanel
        sharedFolders={[{ hostName: null, folder: "a-b-c", servers: [server("a", "b-c", true), server("a-b", "c")] }]}
      />,
    );

    const card = screen.getByTestId("shared-folders-card");
    const links = within(card).getAllByRole("link") as HTMLAnchorElement[];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/projects/a/servers/id-a-b-c",
      "/projects/a-b/servers/id-a-b-c",
    ]);
    const [running, stopped] = within(card).getAllByTestId("shared-folder-server");
    expect(running.textContent).toContain("runs now: uses the folder");
    expect(stopped.textContent).not.toContain("runs now");
    // Which one to keep, and how the others get a folder of their own.
    expect(within(card).getByText(/keep the server whose world the folder holds/)).toBeTruthy();
    expect(within(card).getByText(/create a new server with another identifier, restore one of its backups there/)).toBeTruthy();
    expect(within(card).getByText(/Deleting a server removes its record, not the folder and not its backups/)).toBeTruthy();
    // A move is not the way: it takes the folder from the servers that stay.
    expect(within(card).getByText(/Do not move one of them to another host/)).toBeTruthy();
  });
});

describe("the card of servers without their folder key", () => {
  it("is not there when every server has its key", () => {
    render(<AdminDashboardClient data={DATA} canMovePanel sharedFolders={[]} keylessServers={[]} />);
    expect(screen.queryByTestId("keyless-servers-card")).toBeNull();
  });

  it("lists each one with its host, the server that holds its key, and what puts it right", () => {
    render(
      <AdminDashboardClient
        data={DATA}
        canMovePanel
        keylessServers={[
          { hostName: "node-one", folder: "p-x", server: server("p", "x"), heldBy: "q/y" },
          { hostName: null, folder: "p-z", server: server("p", "z"), heldBy: null },
        ]}
      />,
    );

    const card = screen.getByTestId("keyless-servers-card");
    expect(within(card).getByText("Servers without their folder key")).toBeTruthy();
    const rows = within(card).getAllByTestId("keyless-server-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("p-x");
    expect(rows[0].textContent).toContain("node-one");
    expect(rows[0].textContent).toContain("Its key is held by q/y");
    expect(rows[1].textContent).toContain("This machine");
    expect(rows[1].textContent).not.toContain("held by");
    expect((within(rows[0]).getByRole("link") as HTMLAnchorElement).getAttribute("href")).toBe(
      "/projects/p/servers/id-p-x",
    );
    expect(within(card).getByText(/Restart the panel/)).toBeTruthy();
  });
});
