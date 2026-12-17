"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  Archive,
  FolderOpen,
  Gauge,
  KeyRound,
  MessageCircle,
  Puzzle,
  ScrollText,
  ServerOff,
  Settings,
  SlidersHorizontal,
  SquareTerminal,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useLocale } from "@/context/locale-context";
import { useMediaQuery } from "@/lib/hooks/use-client-store";
import { useServerStatus } from "@/lib/hooks/use-server-status";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { OverviewTab } from "./tabs/OverviewTab";
import { ConsoleTab } from "./tabs/ConsoleTab";
import { ServerLogsTab } from "./ServerLogsTab";

import { ServerFilesTab } from "./ServerFilesTab";
import { ServerAddonsTab } from "./ServerAddonsTab";
import { PackModsTab } from "./PackModsTab";
import { ServerBackupsTab } from "./ServerBackupsTab";
import { ServerAccessTab } from "./ServerAccessTab";
import { SettingsTab } from "./tabs/SettingsTab";
import type { ConnectionHost } from "./tabs/connection-section";
import { ConfigurationTab } from "./tabs/ConfigurationTab";
import { PlayersTab } from "./tabs/PlayersTab";
import { DiscordTab } from "./tabs/DiscordTab";
import { MoveStatus } from "./move/move-status";
import { RestoreOnNode, type RestoreOnNodeView } from "./restore-on-node";

interface ServerPlain {
  _id: string;
  name: string;
  identifier: string;
  status: string;
  runtime: string;
  version?: string;
  modLoader?: string;
  serverType?: string;
  /** A modpack server's loader, as the panel read it from the pack. */
  resolvedLoader?: string;
  /** The loader its settings give for the PROXY protocol, before the pack's. */
  proxyLoader?: string | null;
  port: number;
  rconPort?: number;
  memory: number;
  image: string;
  tag: string;
  containerId?: string;
  containerStatus?: string;
  javaArgs?: string;
  javaVersion?: string;
  startOnBoot: boolean;
  /** `ownerOnly`: the project's owner or an admin, whose access only the owner changes. */
  access: { userId: string; username: string; permissions: string[]; ownerOnly?: boolean }[];
  createdAt: string;
  /** The node the server is on; none for this machine. */
  node?: { name: string } | null;
  /** "local" or the id of the node the server is on. */
  hostId?: string;
  hostReachable?: boolean;
  /** The node was revoked: the server can only be deleted. */
  hostRemoved?: boolean;
  /** The node's runner calls, but this panel does not serve it: one of the two must be updated. */
  hostRunner?: "too-old" | "too-new" | null;
  /** Reached by name through its host's router; none: by its own port. */
  route?: { name: string; proxy?: string; why?: string } | null;
  /** A restore its node may still run that the panel lost sight of (restoreLeftToNode). */
  restoreOnNode?: RestoreOnNodeView | null;
  /** What its host does for routing (the settings' Connection section). */
  routingHost?: ConnectionHost;
}

interface Props {
  server: ServerPlain;
  projectKey: string;
  isOwner: boolean;
  userPermissions: string[];
  /** May move the server to another host (the project's owner and admins). */
  canMove?: boolean;
  /** Owns or is a member of the server's project (else here by a server-level grant). */
  inProject?: boolean;
}

type GroupId = "server" | "content" | "game" | "manage";

interface TabDef {
  value: string;
  label: string;
  icon: LucideIcon;
  group: GroupId;
  show: boolean;
}

const GROUP_ORDER: GroupId[] = ["server", "content", "game", "manage"];

export function ServerDetailTabs({
  server,
  projectKey,
  isOwner,
  userPermissions,
  canMove = false,
  inProject = true,
}: Props) {
  const { t } = useLocale();
  const searchParams = useSearchParams();
  // Radix needs the real orientation for arrow-key navigation; the layout
  // itself is pure CSS, so nothing shifts when this resolves.
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const can = (perm: string) => isOwner || userPermissions.includes(perm);

  // One source for the server's status on this page. The tabs used to get the
  // status the page was rendered with, so a tab opened after a start or stop
  // (or after a crash) still showed, and acted on, the old one.
  const live = useServerStatus(server._id, server);

  // Eleven destinations, sorted into four plain-language groups so the
  // list can be scanned instead of read.
  const tabs: TabDef[] = [
    { value: "overview", label: t("servers.tabs.overview"), icon: Gauge, group: "server", show: true },
    { value: "console", label: t("servers.tabs.console"), icon: SquareTerminal, group: "server", show: can("server.console") },
    { value: "logs", label: t("servers.tabs.logs"), icon: ScrollText, group: "server", show: true },
    { value: "files", label: t("servers.tabs.files"), icon: FolderOpen, group: "content", show: can("server.files") },
    { value: "addons", label: t("servers.tabs.addons"), icon: Puzzle, group: "content", show: can("server.files") },
    { value: "backups", label: t("servers.tabs.backups"), icon: Archive, group: "content", show: can("server.backups") },
    { value: "players", label: t("servers.tabs.players"), icon: Users, group: "game", show: can("server.settings") },
    { value: "config", label: t("servers.tabs.config"), icon: SlidersHorizontal, group: "game", show: can("server.settings") },
    { value: "discord", label: t("servers.tabs.discord"), icon: MessageCircle, group: "game", show: can("server.settings") },
    { value: "access", label: t("servers.tabs.access"), icon: KeyRound, group: "manage", show: can("server.settings") },
    { value: "settings", label: t("servers.tabs.settings"), icon: Settings, group: "manage", show: can("server.settings") },
  ].filter((tab) => tab.show) as TabDef[];

  const visibleValues = new Set(tabs.map((tab) => tab.value));
  const defaultTab = tabs[0]?.value ?? "overview";

  // The open tab lives in the URL (?tab=console): a reload, a shared link
  // or the back button returns to the same place.
  const requested = searchParams.get("tab");
  const [tab, setTab] = useState(
    requested && visibleValues.has(requested) ? requested : defaultTab,
  );

  const onTabChange = (next: string) => {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === defaultTab) url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(null, "", url);
  };

  // Phone: the bar scrolls sideways, so keep the open tab in view — a deep
  // link (?tab=settings) can open one that starts off-screen.
  const listRef = useRef<HTMLDivElement>(null);
  const firstRun = useRef(true);
  useEffect(() => {
    const list = listRef.current;
    const active = list?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    const instant =
      firstRun.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    firstRun.current = false;
    if (!list || !active || list.scrollWidth <= list.clientWidth) return;
    const a = active.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    list.scrollTo({
      left: list.scrollLeft + (a.left - l.left) - (l.width - a.width) / 2,
      behavior: instant ? "auto" : "smooth",
    });
  }, [tab]);

  const tabValues = tabs.map((tab) => tab.value).join("|");
  const groups = useMemo(
    () =>
      GROUP_ORDER.map((id) => ({
        id,
        label: t(`servers.tabGroups.${id}`),
        tabs: tabs.filter((tab) => tab.group === id),
      })).filter((g) => g.tabs.length > 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, tabValues],
  );

  return (
    <Tabs
      value={tab}
      onValueChange={onTabChange}
      orientation={isDesktop ? "vertical" : "horizontal"}
      className="lg:grid lg:grid-cols-[13.5rem_minmax(0,1fr)] lg:items-start lg:gap-8"
    >
      {/* Phone: one scrolling bar. Desktop: a grouped rail that stays put. */}
      <TabsList
        ref={listRef}
        bare
        className="flex gap-1 overflow-x-auto rounded-lg bg-secondary p-1 scrollbar-none lg:sticky lg:top-0 lg:flex-col lg:gap-5 lg:overflow-visible lg:rounded-none lg:bg-transparent lg:p-0"
      >
        {groups.map((group) => (
          <div key={group.id} className="contents lg:flex lg:flex-col lg:gap-0.5">
            <p
              role="presentation"
              className="hidden px-3 pb-1 text-xs font-medium text-muted-foreground lg:block"
            >
              {group.label}
            </p>
            {group.tabs.map((item) => {
              const Icon = item.icon;
              return (
                <TabsTrigger
                  key={item.value}
                  value={item.value}
                  bare
                  className="h-9 justify-center px-3.5 lg:h-10 lg:w-full lg:justify-start lg:rounded-lg lg:px-3"
                >
                  <Icon />
                  {item.label}
                </TabsTrigger>
              );
            })}
          </div>
        ))}
      </TabsList>

      <div className="min-w-0">
        {/* A move going on, failed, or waiting for its confirmation (see ServerMoveProvider). */}
        <MoveStatus />
        {server.restoreOnNode && !server.hostRemoved && (
          <RestoreOnNode restore={server.restoreOnNode} node={server.node?.name ?? ""} />
        )}
        {server.hostRemoved ? (
          <div
            role="alert"
            className="mb-4 flex gap-3 rounded-lg border border-destructive/40 bg-destructive-muted p-3 text-sm"
          >
            <ServerOff className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
            <div className="min-w-0">
              <p className="font-medium text-foreground">
                {t("servers.hosts.removedTitle", { name: server.node?.name ?? "" })}
              </p>
              <p className="text-muted-foreground">{t("servers.hosts.removedDesc")}</p>
            </div>
          </div>
        ) : live.hostReachable === false && (
          <div
            role="alert"
            className="mb-4 flex gap-3 rounded-lg border border-warning/40 bg-warning-muted p-3 text-sm"
          >
            <ServerOff className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
            <div className="min-w-0">
              <p className="font-medium text-foreground">
                {t(
                  server.hostRunner === "too-old"
                    ? "servers.hosts.runnerTooOldTitle"
                    : server.hostRunner === "too-new"
                      ? "servers.hosts.runnerTooNewTitle"
                      : "servers.hosts.unreachableTitle",
                  { name: server.node?.name ?? "" },
                )}
              </p>
              <p className="text-muted-foreground">
                {t(server.hostRunner ? "servers.hosts.runnerDesc" : "servers.hosts.unreachableDesc")}
              </p>
            </div>
          </div>
        )}
        {visibleValues.has("overview") && (
          <TabsContent value="overview" className="lg:mt-0">
            <OverviewTab
              server={server}
              projectKey={projectKey}
              live={live}
              canUseConsole={can("server.console")}
            />
          </TabsContent>
        )}
        {visibleValues.has("console") && (
          <TabsContent value="console" className="lg:mt-0">
            <ConsoleTab
              serverId={server._id}
              projectKey={projectKey}
              serverStatus={live.status}
              hostReachable={live.hostReachable}
            />
          </TabsContent>
        )}
        {visibleValues.has("logs") && (
          <TabsContent value="logs" className="lg:mt-0">
            <ServerLogsTab serverId={server._id} serverStatus={live.status} />
          </TabsContent>
        )}
        {visibleValues.has("files") && (
          <TabsContent value="files" className="lg:mt-0">
            <ServerFilesTab serverId={server._id} />
          </TabsContent>
        )}
        {visibleValues.has("addons") && (
          <TabsContent value="addons" className="lg:mt-0">
            {(server.serverType === "curseforge" || server.serverType === "modrinth") ? (
              <PackModsTab
                serverId={server._id}
                packType={server.serverType as "curseforge" | "modrinth"}
              />
            ) : (
              <ServerAddonsTab serverId={server._id} modLoader={server.modLoader ?? server.serverType} />
            )}
          </TabsContent>
        )}
        {visibleValues.has("backups") && (
          <TabsContent value="backups" className="lg:mt-0">
            <ServerBackupsTab
              serverId={server._id}
              serverName={server.name}
              node={server.node ?? null}
              hostReachable={live.hostReachable ?? true}
            />
          </TabsContent>
        )}
        {visibleValues.has("config") && (
          <TabsContent value="config" className="lg:mt-0">
            <ConfigurationTab serverId={server._id} live={live} />
          </TabsContent>
        )}
        {visibleValues.has("players") && (
          <TabsContent value="players" className="lg:mt-0">
            <PlayersTab
              serverId={server._id}
              serverStatus={live.status}
              serverName={server.name}
            />
          </TabsContent>
        )}
        {visibleValues.has("discord") && (
          <TabsContent value="discord" className="lg:mt-0">
            <DiscordTab serverId={server._id} />
          </TabsContent>
        )}
        {visibleValues.has("access") && (
          <TabsContent value="access" className="lg:mt-0">
            <ServerAccessTab
              serverId={server._id}
              access={server.access}
              isOwner={isOwner}
              held={userPermissions}
            />
          </TabsContent>
        )}
        {visibleValues.has("settings") && (
          <TabsContent value="settings" className="lg:mt-0">
            <SettingsTab
              server={server}
              projectKey={projectKey}
              live={live}
              hostRemoved={server.hostRemoved}
              canMove={canMove}
              routingHost={server.routingHost}
              inProject={inProject}
            />
          </TabsContent>
        )}
      </div>
    </Tabs>
  );
}
