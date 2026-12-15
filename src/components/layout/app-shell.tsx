"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { motion } from "framer-motion";
import {
  Activity,
  ChevronRight,
  ExternalLink,
  Files,
  FolderKanban,
  HardDrive,
  LayoutDashboard,
  Menu,
  Network,
  PanelLeft,
  Puzzle,
  ScrollText,
  Search,
  ServerCog,
  ShieldCheck,
  Upload,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { spring } from "@/lib/motion";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UserProfileButton } from "./user-profile-button";
import { NotificationBell } from "./NotificationBell";
import { CommandPalette, type PaletteItem } from "./command-palette";
import { CrumbProvider, useCrumbLabels } from "./crumbs";
import { Logo } from "./logo";
import { LanguageSwitcher } from "@/components/ui/language-switcher";
import { ThemeSwitcher } from "@/components/ui/theme-switcher";
import { useLocale } from "@/context/locale-context";
import { useIsApplePlatform, useStoredFlag } from "@/lib/hooks/use-client-store";
import type { CurrentUserResponse } from "@/lib/api/types";

export interface ModuleSidebarItem {
  moduleId: string;
  label: string;
  icon: string;
  description?: string;
  type: "docker" | "code";
}

interface AppShellProps {
  children: React.ReactNode;
  currentUser: CurrentUserResponse;
  projects?: Array<{ _id: string; key: string; name: string }>;
  moduleItems?: ModuleSidebarItem[];
  isAdmin?: boolean;
  /** System-admin (`admin.system`) — gates the cross-project audit log tab. */
  canViewAuditLog?: boolean;
  /** `nodes.manage` — the node list. */
  canManageNodes?: boolean;
  /** Owns or belongs to a network, or may create one (#57): the Networks link. */
  showNetworks?: boolean;
}

interface NavItem {
  label: string;
  href: string;
  icon: LucideIcon;
  /** Only active on an exact path match (section landing pages). */
  exact?: boolean;
}

interface NavGroup {
  title: string;
  items: NavItem[];
}

const COLLAPSE_KEY = "aethera.sidebar.collapsed";
const NO_PROJECTS: NonNullable<AppShellProps["projects"]> = [];
const NO_MODULES: ModuleSidebarItem[] = [];

export function AppShell(props: AppShellProps) {
  return (
    <CrumbProvider>
      <Shell {...props} />
    </CrumbProvider>
  );
}

function Shell({
  children,
  currentUser,
  projects = NO_PROJECTS,
  moduleItems = NO_MODULES,
  isAdmin,
  canViewAuditLog,
  canManageNodes,
  showNetworks,
}: AppShellProps) {
  const pathname = usePathname();
  const { t } = useLocale();
  // The sidebar preference survives reloads and is shared across tabs.
  const [collapsed, setCollapsed] = useStoredFlag(COLLAPSE_KEY);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const isMac = useIsApplePlatform();
  const mainRef = useRef<HTMLElement>(null);

  const toggleCollapsed = () => setCollapsed(!collapsed);
  const closeMobile = () => setMobileOpen(false);

  // ⌘K / Ctrl+K opens the jump-to palette from anywhere; Escape dismisses
  // the mobile drawer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      } else if (e.key === "Escape") {
        setMobileOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A new page starts at the top.
  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [pathname]);

  const navGroups: NavGroup[] = useMemo(
    () => [
      {
        title: t("nav.workspace"),
        items: [
          { label: t("nav.dashboard"), href: "/dashboard", icon: LayoutDashboard },
          { label: t("nav.projects"), href: "/projects", icon: FolderKanban },
          ...(showNetworks ? [{ label: t("nav.networks"), href: "/networks", icon: Network }] : []),
        ],
      },
      {
        title: t("nav.verzeichnis"),
        items: [
          { label: t("nav.upload"), href: "/verzeichnis/upload", icon: Upload },
          { label: t("nav.backups"), href: "/verzeichnis/backups", icon: HardDrive },
          { label: t("nav.files"), href: "/verzeichnis/dateien", icon: Files },
        ],
      },
      ...(isAdmin
        ? [
            {
              title: t("nav.admin"),
              items: [
                { label: t("nav.system"), href: "/admin", icon: Activity, exact: true },
                { label: t("nav.users"), href: "/admin/users", icon: Users },
                { label: t("nav.roles"), href: "/admin/roles", icon: ShieldCheck },
                { label: t("nav.modules"), href: "/admin/modules", icon: Puzzle },
                ...(canManageNodes
                  ? [{ label: t("nav.nodes"), href: "/admin/nodes", icon: ServerCog }]
                  : []),
                ...(canViewAuditLog
                  ? [{ label: t("nav.auditLog"), href: "/admin/audit-log", icon: ScrollText }]
                  : []),
              ],
            },
          ]
        : []),
    ],
    [t, isAdmin, canViewAuditLog, canManageNodes, showNetworks],
  );

  const projectLinks = useMemo(
    () => projects.map((p) => ({ ...p, href: `/projects/${p.key}` })),
    [projects],
  );

  // Exactly one item is active: the most specific link matching the path.
  // (A project page highlights that project, not "Projects" as well.)
  const activeHref = useMemo(() => {
    const candidates = [
      ...navGroups.flatMap((g) => g.items),
      ...projectLinks.map((p) => ({ href: p.href, exact: false })),
    ];
    let best = "";
    for (const c of candidates) {
      const match = c.exact
        ? pathname === c.href
        : pathname === c.href || pathname.startsWith(c.href + "/");
      if (match && c.href.length > best.length) best = c.href;
    }
    return best;
  }, [navGroups, projectLinks, pathname]);

  const paletteItems: PaletteItem[] = useMemo(
    () => [
      ...navGroups.flatMap((g) =>
        g.items.map((item) => ({
          id: item.href,
          label: item.label,
          group: g.title,
          href: item.href,
          icon: item.icon,
        })),
      ),
      ...projectLinks.map((p) => ({
        id: p.href,
        label: p.name,
        group: t("nav.projectsSection"),
        href: p.href,
        icon: FolderKanban,
      })),
      ...moduleItems.map((m) => ({
        id: `module-${m.moduleId}`,
        label: m.label,
        group: t("nav.modulesSection"),
        href:
          m.type === "docker"
            ? `/api/modules/${m.moduleId}/launch`
            : `/modules/${m.moduleId}`,
        icon: Puzzle,
        external: m.type === "docker",
      })),
    ],
    [navGroups, projectLinks, moduleItems, t],
  );

  return (
    <div className="flex h-dvh overflow-hidden">
      {/* Mobile scrim */}
      <div
        aria-hidden
        onClick={() => setMobileOpen(false)}
        className={cn(
          "scrim fixed inset-0 z-40 transition-opacity duration-200 lg:hidden",
          mobileOpen ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      />

      {/* Sidebar — a glass pane floating over the backdrop */}
      <aside
        className={cn(
          "spring-smooth fixed inset-y-0 left-0 z-50 w-[17.5rem] p-3 transition-[width,translate] lg:static lg:z-auto lg:pr-0",
          collapsed ? "lg:w-[5.25rem]" : "lg:w-[17.5rem]",
          mobileOpen ? "translate-x-0" : "-translate-x-full lg:translate-x-0",
        )}
      >
        <div className="glass flex h-full flex-col overflow-hidden rounded-2xl">
          {/* Brand */}
          <div
            className={cn(
              "flex h-14 shrink-0 items-center gap-2.5 px-3",
              collapsed && "lg:justify-center lg:px-0",
            )}
          >
            <Link
              href="/dashboard"
              onClick={closeMobile}
              className={cn(
                "focus-ring flex min-w-0 flex-1 items-center gap-2.5 rounded-md",
                collapsed && "lg:hidden",
              )}
            >
              <Logo size={32} className="rounded-[9px] shadow-z1" />
              <span className="truncate text-[1.0625rem] font-semibold tracking-tight">
                Aethera
              </span>
            </Link>
            <Button
              variant="ghost"
              size="icon"
              onClick={toggleCollapsed}
              aria-label={collapsed ? t("nav.expand") : t("nav.collapse")}
              aria-pressed={collapsed}
              className="hidden h-9 w-9 shrink-0 text-muted-foreground lg:inline-flex"
            >
              <PanelLeft />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setMobileOpen(false)}
              aria-label={t("nav.closeMenu")}
              className="h-9 w-9 shrink-0 text-muted-foreground lg:hidden"
            >
              <X />
            </Button>
          </div>

          {/* Navigation */}
          <motion.nav
            layoutScroll
            className="flex-1 space-y-5 overflow-y-auto overflow-x-hidden px-2 pb-3 pt-1"
          >
            {navGroups.map((group) => (
              <NavSection key={group.title} title={group.title} collapsed={collapsed}>
                {group.items.map((item) => (
                  <NavLink
                    key={item.href}
                    href={item.href}
                    label={item.label}
                    icon={item.icon}
                    active={activeHref === item.href}
                    collapsed={collapsed}
                    onNavigate={closeMobile}
                  />
                ))}
              </NavSection>
            ))}

            {moduleItems.length > 0 && (
              <NavSection title={t("nav.modulesSection")} collapsed={collapsed}>
                {moduleItems.map((item) => (
                  <NavLink
                    key={item.moduleId}
                    href={
                      item.type === "docker"
                        ? `/api/modules/${item.moduleId}/launch`
                        : `/modules/${item.moduleId}`
                    }
                    label={item.label}
                    icon={Puzzle}
                    external={item.type === "docker"}
                    hint={item.description}
                    active={false}
                    collapsed={collapsed}
                    onNavigate={closeMobile}
                  />
                ))}
              </NavSection>
            )}

            <NavSection title={t("nav.projectsSection")} collapsed={collapsed}>
              {projectLinks.length > 0 ? (
                projectLinks.map((project) => (
                  <NavLink
                    key={project._id}
                    href={project.href}
                    label={project.name}
                    icon={FolderKanban}
                    active={activeHref === project.href}
                    collapsed={collapsed}
                    onNavigate={closeMobile}
                  />
                ))
              ) : (
                <p
                  className={cn(
                    "px-3 py-2 text-xs text-muted-foreground",
                    collapsed && "lg:hidden",
                  )}
                >
                  {t("nav.noProjects")}
                </p>
              )}
            </NavSection>
          </motion.nav>

          {/* Account + preferences */}
          <div className="shrink-0 space-y-1 border-t border-border p-2">
            <UserProfileButton user={currentUser} collapsed={collapsed} />
            <div
              className={cn(
                "flex items-center gap-1 px-1 pb-0.5",
                collapsed && "lg:flex-col lg:gap-2 lg:px-0",
              )}
            >
              {/* The toggle is wider than the collapsed rail: shrink it there. */}
              <span className={cn("inline-flex shrink-0", collapsed && "lg:scale-[0.72]")}>
                <ThemeSwitcher />
              </span>
              <LanguageSwitcher
                side="right"
                className={cn("flex-1 justify-start", collapsed && "lg:hidden")}
              />
              <span className={cn("hidden", collapsed && "lg:block")}>
                <LanguageSwitcher compact side="right" />
              </span>
            </div>
          </div>
        </div>
      </aside>

      {/* Content column: the page scrolls underneath the floating top bar */}
      <div className="relative flex min-w-0 flex-1 flex-col">
        <header className="pointer-events-none absolute inset-x-0 top-0 z-30 p-3">
          <div className="glass-thin pointer-events-auto flex h-12 items-center gap-1 rounded-xl px-1.5">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setMobileOpen(true)}
              aria-label={t("nav.openMenu")}
              className="h-9 w-9 shrink-0 lg:hidden"
            >
              <Menu />
            </Button>

            <Breadcrumbs projects={projects} />

            <div className="ml-auto flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => setPaletteOpen(true)}
                aria-label={t("nav.search")}
                className="press focus-ring flex h-9 cursor-pointer items-center gap-2 rounded-md px-2.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground sm:w-56 sm:border sm:border-border sm:bg-control"
              >
                <Search className="h-4 w-4 shrink-0" />
                <span className="hidden flex-1 truncate text-left sm:inline">
                  {t("nav.search")}
                </span>
                <kbd className="hidden rounded-[5px] border border-border bg-secondary px-1.5 py-0.5 font-sans text-[11px] font-medium leading-none text-muted-foreground sm:inline">
                  {isMac ? "⌘K" : "Ctrl K"}
                </kbd>
              </button>
              <NotificationBell />
            </div>
          </div>
        </header>

        <main
          ref={mainRef}
          className="h-full overflow-y-auto px-4 pb-12 pt-[5.25rem] sm:px-6 lg:px-8"
        >
          <div className="mx-auto w-full max-w-[88rem]">{children}</div>
        </main>
      </div>

      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        items={paletteItems}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */

function NavSection({
  title,
  collapsed,
  children,
}: {
  title: string;
  collapsed: boolean;
  children: React.ReactNode;
}) {
  return (
    <div>
      <p
        className={cn(
          "mb-1 px-3 text-xs font-medium text-muted-foreground",
          collapsed && "lg:hidden",
        )}
      >
        {title}
      </p>
      {/* Collapsed: a hairline stands in for the heading. */}
      <div
        aria-hidden
        className={cn("mx-3 mb-2 hidden h-px bg-border", collapsed && "lg:block")}
      />
      <div className="flex flex-col gap-0.5">{children}</div>
    </div>
  );
}

function NavLink({
  href,
  label,
  icon: Icon,
  active,
  collapsed,
  external,
  hint,
  onNavigate,
}: {
  href: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
  collapsed: boolean;
  external?: boolean;
  hint?: string;
  /** Called when the link is followed (closes the mobile drawer). */
  onNavigate?: () => void;
}) {
  const className = cn(
    "focus-ring group relative flex h-10 items-center gap-3 rounded-lg px-3 text-sm font-medium transition-colors duration-150",
    active
      ? "text-foreground"
      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
    collapsed && "lg:justify-center lg:px-0",
  );

  const content = (
    <>
      {/* One selection pill for the whole sidebar: it travels to the new
          item instead of blinking off and on. */}
      {active && (
        <motion.span
          layoutId="nav-pill"
          transition={spring.snappy}
          className="absolute inset-0 rounded-lg border border-border bg-accent shadow-z1 inset-shadow-edge"
        />
      )}
      <Icon
        className={cn(
          "relative h-[18px] w-[18px] shrink-0 transition-colors",
          active && "text-brand",
        )}
      />
      <span className={cn("relative min-w-0 flex-1 truncate", collapsed && "lg:hidden")}>
        {label}
      </span>
      {external && (
        <ExternalLink
          className={cn(
            "relative h-3.5 w-3.5 shrink-0 opacity-60",
            collapsed && "lg:hidden",
          )}
        />
      )}
    </>
  );

  const link = external ? (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onNavigate}
      className={className}
      title={collapsed ? undefined : hint}
    >
      {content}
    </a>
  ) : (
    <Link
      href={href}
      onClick={onNavigate}
      className={className}
      aria-current={active ? "page" : undefined}
      title={collapsed ? undefined : hint}
    >
      {content}
    </Link>
  );

  if (!collapsed) return link;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      <TooltipContent side="right" className="hidden lg:block">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/* ------------------------------------------------------------------ */

/** "Where am I" — derived from the URL, with names supplied by pages. */
function Breadcrumbs({
  projects,
}: {
  projects: Array<{ key: string; name: string }>;
}) {
  const pathname = usePathname();
  const { t } = useLocale();
  const labels = useCrumbLabels();

  const crumbs = useMemo(() => {
    const seg = pathname.split("/").filter(Boolean);
    const out: Array<{ label: string; href?: string }> = [];
    const [root, a, b, c] = seg;

    if (root === "dashboard") {
      out.push({ label: t("nav.dashboard") });
    } else if (root === "projects") {
      out.push({ label: t("nav.projects"), href: "/projects" });
      if (a) {
        const name = projects.find((p) => p.key === a)?.name ?? a;
        out.push({ label: name, href: `/projects/${a}` });
        if (b === "servers" && c) {
          out.push({
            label: c === "new" ? t("nav.newServer") : (labels[c] ?? t("nav.server")),
          });
        }
      }
    } else if (root === "networks") {
      out.push({ label: t("nav.networks"), href: "/networks" });
      if (a === "new") {
        out.push({ label: t("networks.list.new") });
      } else if (a) {
        out.push({ label: labels[a] ?? a, href: `/networks/${a}` });
        if (b) out.push({ label: t(`networks.tabs.${b}`) });
      }
    } else if (root === "verzeichnis") {
      out.push({ label: t("nav.verzeichnis"), href: "/verzeichnis" });
      const sub: Record<string, string> = {
        upload: t("nav.upload"),
        backups: t("nav.backups"),
        dateien: t("nav.files"),
      };
      if (a) out.push({ label: sub[a] ?? a });
    } else if (root === "admin") {
      out.push({ label: t("nav.admin"), href: "/admin" });
      const sub: Record<string, string> = {
        users: t("nav.users"),
        roles: t("nav.roles"),
        modules: t("nav.modules"),
        nodes: t("nav.nodes"),
        "audit-log": t("nav.auditLog"),
        "panel-move": t("nav.panelMove"),
      };
      if (a) out.push({ label: sub[a] ?? a, href: `/admin/${a}` });
      if (a === "modules" && b) out.push({ label: labels[b] ?? b });
    } else if (root === "modules" && a) {
      out.push({ label: t("nav.modules") });
      out.push({ label: labels[a] ?? a });
    }
    // The last crumb is the current page: never a link.
    if (out.length) delete out[out.length - 1].href;
    return out;
  }, [pathname, projects, labels, t]);

  if (crumbs.length === 0) return <div className="flex-1" />;

  return (
    <nav
      aria-label={t("nav.breadcrumb")}
      className="flex min-w-0 flex-1 items-center gap-1 px-1.5 text-sm"
    >
      {crumbs.map((crumb, i) => {
        const last = i === crumbs.length - 1;
        return (
          <Fragment key={`${crumb.label}-${i}`}>
            {i > 0 && (
              <ChevronRight
                aria-hidden
                className="hidden h-3.5 w-3.5 shrink-0 text-muted-foreground/60 sm:block"
              />
            )}
            {crumb.href ? (
              // Small screens show the current page only.
              <Link
                href={crumb.href}
                className="focus-ring hidden max-w-[12rem] truncate rounded-sm px-1.5 py-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:block"
              >
                {crumb.label}
              </Link>
            ) : (
              <span
                aria-current={last ? "page" : undefined}
                className={cn(
                  "truncate px-1.5 py-1",
                  last
                    ? "font-semibold text-foreground"
                    : "hidden text-muted-foreground sm:block",
                )}
              >
                {crumb.label}
              </span>
            )}
          </Fragment>
        );
      })}
    </nav>
  );
}
