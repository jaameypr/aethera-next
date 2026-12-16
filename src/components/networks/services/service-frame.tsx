"use client";

import { createContext, useContext, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ArrowLeft, CircleSlash, Eye, Loader2, Server, Waypoints } from "lucide-react";
import { CrumbLabel } from "@/components/layout/crumbs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { useLocale } from "@/context/locale-context";
import { formatBytes } from "@/lib/formatters";
import { usePolled } from "@/lib/hooks/use-polled";
import type { NetworkPermission } from "@/lib/networks/permissions";
import { serviceHref } from "@/lib/networks/service-names";
import { serviceTabHref, visibleServiceTabs } from "@/lib/networks/service-tabs";
import type { ServiceAnswer, ServiceView } from "@/lib/networks/service-types";
import { cn } from "@/lib/utils";
import { ServiceActions, ServiceActionsNote } from "./service-actions";
import { PhaseBadge, SERVICE_POLL_MS, StateNotice, playersText } from "./service-parts";

/** What the frame of a service's page gives its tabs. */
export interface NetworkServiceContext {
  networkKey: string;
  /** As it was last seen; the frame draws no tab without one. */
  service: ServiceView;
  /** What is shown is the last that was known: its node, or CloudNet there, does not answer. */
  stale: boolean;
  can: (permission: NetworkPermission) => boolean;
  /** Asks for its state now. */
  refresh: () => Promise<void>;
}

const ServiceContext = createContext<NetworkServiceContext | null>(null);

/** The service this tab is about. Only inside the pages under /networks/[key]/services/[name]. */
export function useNetworkService(): NetworkServiceContext {
  const value = useContext(ServiceContext);
  if (!value) throw new Error("useNetworkService is for the tabs of a service's page");
  return value;
}

/**
 * The frame of a service's page (#59): its name, its state (asked for again
 * and again), its buttons and its tabs. It also says when the service is
 * gone. A rotating one that ended does not come back: CloudNet starts
 * another, maybe under the same name, and that one is not shown in its place
 * without a word.
 */
export function ServiceFrame({
  networkKey,
  name,
  permissions,
  children,
}: {
  networkKey: string;
  name: string;
  permissions: NetworkPermission[];
  children: React.ReactNode;
}) {
  const { t } = useLocale();
  const router = useRouter();
  const { data, failed, refused, refresh } = usePolled<ServiceAnswer>(`/api${serviceHref(networkKey, name)}`, SERVICE_POLL_MS);
  /** The run of a rotating service this page is about; the one it was opened with. */
  const [run, setRun] = useState<string | null>(null);
  const service = data?.service ?? null;
  const rotating = service !== null && !service.static;

  if (rotating && run === null) setRun(service.uniqueId);

  // Not in the network any more, or it was deleted: nothing here to show.
  const left = refused?.status === 404 && refused.code === "NETWORK_NOT_FOUND";
  useEffect(() => {
    if (left) router.replace("/networks");
  }, [left, router]);

  const stale = failed || (data?.stale ?? true);
  const context = useMemo<NetworkServiceContext | null>(
    () => service && { networkKey, service, stale, can: (permission) => permissions.includes(permission), refresh },
    [networkKey, service, stale, permissions, refresh],
  );

  const list = `/networks/${networkKey}/services`;
  const back = (
    <Button asChild variant="outline">
      <Link href={list}>
        <ArrowLeft className="h-4 w-4" aria-hidden />
        {t("networkServices.toList")}
      </Link>
    </Button>
  );
  const crumb = <CrumbLabel segment={encodeURIComponent(name)} label={name} />;

  if (refused) {
    return (
      <EmptyState
        icon={<CircleSlash className="h-6 w-6" />}
        title={t(refused.status === 401 ? "networkServices.loginEnded" : "networkServices.accessLost")}
        action={back}
      />
    );
  }
  if (!data) {
    return (
      <p role="status" className={cn("flex items-center gap-2 py-10 text-sm", failed ? "text-warning" : "text-muted-foreground")}>
        {crumb}
        {!failed && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
        {t(failed ? "networkServices.panelAway" : "networkServices.loading")}
      </p>
    );
  }

  const replaced = rotating && run !== null && service.uniqueId !== run;
  if (!context || !service || replaced) {
    // Nothing that was read says that it ended: CloudNet does not answer.
    const unread = !service && (data.readAt === null || data.stale || data.problem === "TIMEOUT");
    return (
      <>
        {crumb}
        <EmptyState
          icon={<CircleSlash className="h-6 w-6" />}
          title={t(unread ? "networkServices.unreadTitle" : "networkServices.goneTitle", { name })}
          description={t(unread ? "networkServices.unread" : replaced ? "networkServices.goneReplaced" : "networkServices.gone", { name })}
          action={
            <div className="flex flex-wrap justify-center gap-2">
              {back}
              {replaced && (
                <Button type="button" onClick={() => setRun(service.uniqueId)}>
                  {t("networkServices.openNew", { name })}
                </Button>
              )}
            </div>
          }
        />
      </>
    );
  }

  const Icon = service.kind === "proxy" ? Waypoints : Server;
  return (
    <ServiceContext.Provider value={context}>
      <div className="space-y-5">
        {crumb}
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground">
              <Icon className="h-5 w-5" aria-hidden />
            </span>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="min-w-0 break-all text-xl font-semibold tracking-tight">{service.name}</h2>
                <PhaseBadge service={service} stale={stale || service.old} />
                <Badge variant="outline">{t(service.static ? "networkServices.static" : "networkServices.rotating")}</Badge>
              </div>
              <ServiceFacts service={service} />
              {service.motd && <p className="break-words text-sm text-muted-foreground">{service.motd}</p>}
            </div>
          </div>
          {permissions.includes("network.services") && (
            <div className="space-y-2 lg:max-w-sm lg:shrink-0">
              <ServiceActions networkKey={networkKey} service={service} disabled={stale || service.old} onChanged={refresh} />
              {/* Nothing can be done now: the page says why. */}
              {!stale && !service.old && <ServiceActionsNote service={service} />}
            </div>
          )}
        </div>

        <StateNotice stale={data.stale} problem={data.problem} failed={failed} />
        {service.old && !stale && service.node && (
          <p role="status" className="text-sm text-warning">
            {t(service.node.connected ? "networkServices.nodeSilent" : "networkServices.nodeAway", { node: service.node.name })}
          </p>
        )}
        {!service.listed && data.readAt !== null && (
          <p role="status" className="text-sm text-muted-foreground">
            {t("networkServices.notListed")}
          </p>
        )}

        <ServiceTabs networkKey={networkKey} service={service} permissions={permissions} />
        {children}
      </div>
    </ServiceContext.Provider>
  );
}

/** Its game mode, node, players and load in one line. */
function ServiceFacts({ service }: { service: ServiceView }) {
  const { t, locale } = useLocale();
  const facts: [string, string][] = [
    [t("networkServices.mode"), service.task],
    [t("networkServices.node"), service.node?.name ?? "–"],
    [t("networkServices.players"), playersText(service)],
    ...(service.cpuPercent !== null ? [["CPU", `${service.cpuPercent.toLocaleString(locale, { maximumFractionDigits: 1 })} %`] as [string, string]] : []),
    ...(service.memory
      ? [["RAM", `${formatBytes(service.memory.usedBytes, 0)} / ${formatBytes(service.memory.maxBytes, 0)}`] as [string, string]]
      : []),
  ];
  return (
    <dl className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
      {facts.map(([label, value]) => (
        <div key={label} className="flex min-w-0 gap-1.5">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-all font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The tabs of a service: plain links to the tab pages, each gated on the server on its own. */
function ServiceTabs({
  networkKey,
  service,
  permissions,
}: {
  networkKey: string;
  service: ServiceView;
  permissions: NetworkPermission[];
}) {
  const { t } = useLocale();
  const pathname = usePathname();
  const tabs = visibleServiceTabs(permissions, service.static);
  if (tabs.length === 0) return null;
  return (
    <nav aria-label={t("networkServices.tabs.label", { name: service.name })} className="flex gap-1 overflow-x-auto rounded-lg bg-secondary p-1 scrollbar-none sm:w-fit">
      {tabs.map((id) => {
        const href = serviceTabHref(networkKey, service.name, id);
        const active = pathname === href || pathname.startsWith(`${href}/`);
        return (
          <Link
            key={id}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "focus-ring inline-flex shrink-0 items-center rounded-md px-3.5 py-1.5 text-sm font-medium transition-colors",
              active ? "bg-card text-foreground shadow-z1" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t(`networkServices.tabs.${id}`)}
          </Link>
        );
      })}
    </nav>
  );
}

/** In place of a tab, for who may open none. */
export function ServiceNoTabs() {
  const { t } = useLocale();
  return (
    <EmptyState
      icon={<Eye className="h-6 w-6" />}
      title={t("networkServices.viewOnly")}
      description={t("networkServices.viewOnlyHint")}
      className="py-10"
    />
  );
}
