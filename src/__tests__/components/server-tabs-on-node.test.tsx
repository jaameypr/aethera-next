// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

// The tabs of a server on a node: files, add-ons, player lists and backups
// work there as on this machine.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
const search = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(search.query) }));
vi.mock("@/lib/hooks/use-client-store", () => ({ useMediaQuery: () => true }));
vi.mock("@/lib/hooks/use-server-status", () => ({
  useServerStatus: (_id: string, initial: { status: string; hostReachable?: boolean }) => ({
    ...initial,
    begin: vi.fn(),
    refresh: vi.fn(),
  }),
}));
const none = vi.hoisted(() => () => null);
const backupsTab = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));
vi.mock("@/components/servers/tabs/OverviewTab", () => ({ OverviewTab: none }));
vi.mock("@/components/servers/tabs/ConsoleTab", () => ({ ConsoleTab: none }));
vi.mock("@/components/servers/ServerLogsTab", () => ({ ServerLogsTab: none }));
vi.mock("@/components/servers/ServerFilesTab", () => ({ ServerFilesTab: none }));
vi.mock("@/components/servers/ServerAddonsTab", () => ({ ServerAddonsTab: none }));
vi.mock("@/components/servers/PackModsTab", () => ({ PackModsTab: none }));
vi.mock("@/components/servers/ServerBackupsTab", () => ({
  ServerBackupsTab: (props: Record<string, unknown>) => {
    backupsTab.props = props;
    return null;
  },
}));
vi.mock("@/components/servers/ServerAccessTab", () => ({ ServerAccessTab: none }));
vi.mock("@/components/servers/tabs/SettingsTab", () => ({ SettingsTab: none }));
vi.mock("@/components/servers/tabs/ConfigurationTab", () => ({ ConfigurationTab: none }));
vi.mock("@/components/servers/tabs/PlayersTab", () => ({ PlayersTab: none }));
vi.mock("@/components/servers/tabs/DiscordTab", () => ({ DiscordTab: none }));

import { ServerDetailTabs } from "@/components/servers/ServerDetailTabs";

const SERVER = {
  _id: "s1",
  name: "Survival",
  identifier: "survival",
  status: "running",
  runtime: "minecraft",
  port: 25565,
  memory: 4096,
  image: "itzg/minecraft-server",
  tag: "java21",
  startOnBoot: false,
  access: [],
  createdAt: "2026-01-01T00:00:00.000Z",
};

const tabs = () => screen.getAllByRole("tab").map((tab) => tab.textContent);

afterEach(() => {
  cleanup();
  search.query = "";
});

describe("the tabs of a server", () => {
  it("on this machine are all there", () => {
    render(<ServerDetailTabs server={SERVER} projectKey="proj" isOwner userPermissions={[]} />);
    expect(tabs()).toEqual(expect.arrayContaining(["Files", "Mods/Plugins", "Backups", "Players", "Console", "Logs"]));
  });

  it("of a node that was revoked say the node was removed, not that it cannot be reached", () => {
    render(
      <ServerDetailTabs
        server={{ ...SERVER, node: { name: "berlin" }, hostReachable: false, hostRemoved: true }}
        projectKey="proj"
        isOwner
        userPermissions={[]}
      />,
    );
    expect(screen.getByText("Node berlin was removed")).toBeTruthy();
    expect(screen.queryByText(/cannot be reached/)).toBeNull();
  });

  it("of a node that is away say it cannot be reached", () => {
    render(
      <ServerDetailTabs
        server={{ ...SERVER, node: { name: "berlin" }, hostReachable: false }}
        projectKey="proj"
        isOwner
        userPermissions={[]}
      />,
    );
    expect(screen.getByText("Node berlin cannot be reached")).toBeTruthy();
  });

  it("of a node whose runner the panel does not serve say which of the two to update", () => {
    const { unmount } = render(
      <ServerDetailTabs
        server={{ ...SERVER, node: { name: "berlin" }, hostReachable: false, hostRunner: "too-old" }}
        projectKey="proj"
        isOwner
        userPermissions={[]}
      />,
    );
    expect(screen.getByText("The runner on node berlin must be updated")).toBeTruthy();
    expect(screen.queryByText("Node berlin cannot be reached")).toBeNull();
    unmount();
    render(
      <ServerDetailTabs
        server={{ ...SERVER, node: { name: "berlin" }, hostReachable: false, hostRunner: "too-new" }}
        projectKey="proj"
        isOwner
        userPermissions={[]}
      />,
    );
    expect(screen.getByText(/newer than this panel: update the panel/)).toBeTruthy();
  });

  it("on a node offer files, add-ons, players and backups, and keep the rest", () => {
    render(
      <ServerDetailTabs
        server={{ ...SERVER, node: { name: "berlin" }, hostReachable: true }}
        projectKey="proj"
        isOwner
        userPermissions={[]}
      />,
    );
    const shown = tabs();
    expect(shown).toEqual(
      expect.arrayContaining(["Overview", "Console", "Logs", "Files", "Mods/Plugins", "Backups", "Players", "Configuration", "Settings"]),
    );
  });

  it("on a node tell the backups tab the node and whether it can be reached", () => {
    backupsTab.props = null;
    search.query = "tab=backups";
    render(
      <ServerDetailTabs
        server={{ ...SERVER, node: { name: "berlin" }, hostReachable: false }}
        projectKey="proj"
        isOwner
        userPermissions={[]}
      />,
    );
    expect(backupsTab.props).toMatchObject({ serverId: "s1", node: { name: "berlin" }, hostReachable: false });
  });

  it("on a node offer backups only to who may handle backups", () => {
    render(
      <ServerDetailTabs
        server={{ ...SERVER, node: { name: "berlin" }, hostReachable: true }}
        projectKey="proj"
        isOwner={false}
        userPermissions={["server.backups"]}
      />,
    );
    expect(tabs()).toContain("Backups");
  });

  it("on a node offer files and add-ons only to who may handle files", () => {
    render(
      <ServerDetailTabs
        server={{ ...SERVER, node: { name: "berlin" }, hostReachable: true }}
        projectKey="proj"
        isOwner={false}
        userPermissions={["server.settings"]}
      />,
    );
    const shown = tabs();
    for (const name of ["Files", "Mods/Plugins", "Backups"]) expect(shown).not.toContain(name);
    expect(shown).toContain("Players");
  });
});
