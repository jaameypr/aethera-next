"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { TFunction } from "@/lib/i18n";

/**
 * Lets a page give a human name to a URL segment the shell cannot resolve
 * on its own (a server id, a module id). The top bar breadcrumb reads it.
 *
 *   <CrumbLabel segment={server._id} label={server.name} />
 */
interface CrumbContextValue {
  labels: Record<string, string>;
  register: (segment: string, label: string) => void;
}

const CrumbContext = createContext<CrumbContextValue>({
  labels: {},
  register: () => {},
});

export function CrumbProvider({ children }: { children: React.ReactNode }) {
  const [labels, setLabels] = useState<Record<string, string>>({});

  const register = useCallback((segment: string, label: string) => {
    setLabels((prev) =>
      prev[segment] === label ? prev : { ...prev, [segment]: label },
    );
  }, []);

  const value = useMemo(() => ({ labels, register }), [labels, register]);
  return <CrumbContext.Provider value={value}>{children}</CrumbContext.Provider>;
}

export function useCrumbLabels() {
  return useContext(CrumbContext).labels;
}

export function CrumbLabel({ segment, label }: { segment: string; label: string }) {
  const { register } = useContext(CrumbContext);
  useEffect(() => {
    register(segment, label);
  }, [register, segment, label]);
  return null;
}

/** One step of the top bar's breadcrumb: a link, unless `href` is absent. */
export interface Crumb {
  label: string;
  href?: string;
}

/**
 * "Where am I", from the URL: the breadcrumb of `pathname`, with the names
 * pages gave segments (`labels`), the user's projects (owned or a member of:
 * only theirs link to the project's page) and whether "Admin" links home.
 */
export function crumbTrail({
  pathname,
  projects,
  labels,
  t,
  adminHome,
}: {
  pathname: string;
  projects: Array<{ key: string; name: string }>;
  labels: Record<string, string>;
  t: TFunction;
  adminHome: boolean;
}): Crumb[] {
  const seg = pathname.split("/").filter(Boolean);
  const out: Crumb[] = [];
  const [root, a, b, c] = seg;

  if (root === "dashboard") {
    out.push({ label: t("nav.dashboard") });
  } else if (root === "projects") {
    out.push({ label: t("nav.projects"), href: "/projects" });
    if (a) {
      // The project's page is for its owner and members (the projects listed);
      // who opens one of its servers by a server-level grant gets no link to it.
      const project = projects.find((p) => p.key === a);
      out.push({ label: project?.name ?? a, href: project ? `/projects/${a}` : undefined });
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
      if (b) out.push({ label: t(`networks.tabs.${b}`), href: `/networks/${a}/${b}` });
      // A service, by the name its page gives the segment (it may be escaped in the address).
      if (b === "services" && c) out.push({ label: labels[c] ?? c });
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
    out.push({ label: t("nav.admin"), href: adminHome ? "/admin" : undefined });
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
}
