"use client";

import { useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, Server, Waypoints } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { useLocale } from "@/context/locale-context";
import { usePolled } from "@/lib/hooks/use-polled";
import { isServiceName, serviceHref } from "@/lib/networks/service-names";
import type { ServiceView, ServicesAnswer } from "@/lib/networks/service-types";
import { cn } from "@/lib/utils";
import { ServiceActions, ServiceActionsNote } from "./service-actions";
import { PhaseBadge, SERVICE_POLL_MS, StateNotice, playersText } from "./service-parts";

/**
 * The Services tab (#59): every service of the network with its game mode,
 * node, state and players, asked for again every few seconds. Who may start
 * and stop gets the buttons (`canChange`, from the server); the server
 * decides on every call all the same.
 */
export function NetworkServicesPanel({ networkKey, canChange }: { networkKey: string; canChange: boolean }) {
  const { t } = useLocale();
  const router = useRouter();
  const { data, failed, refused, refresh } = usePolled<ServicesAnswer>(`/api/networks/${networkKey}/services`, SERVICE_POLL_MS);

  const left = refused?.status === 404;
  useEffect(() => {
    if (left) router.replace("/networks");
  }, [left, router]);

  if (refused) {
    return (
      <p role="status" className="text-sm text-warning">
        {t(refused.status === 401 ? "networkServices.loginEnded" : "networkServices.accessLost")}
      </p>
    );
  }
  if (!data) {
    return (
      <p role="status" className={cn("flex items-center gap-2 py-10 text-sm", failed ? "text-warning" : "text-muted-foreground")}>
        {!failed && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
        {t(failed ? "networkServices.panelAway" : "networkServices.loading")}
      </p>
    );
  }

  const stale = failed || data.stale;
  // While all of it is old, the notice above says why.
  const away = stale ? [] : [...new Set(data.services.flatMap((s) => (s.old && s.node ? [s.node.name] : [])))];
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t("networkServices.subtitle")}
        {/* Who may change a service may open its console and logs as well. */}
        {canChange && ` ${t("networkServices.subtitleOpen")}`}
      </p>
      <StateNotice stale={data.stale} problem={data.problem} failed={failed} />
      {away.length > 0 && (
        <p role="status" className="break-words text-sm text-warning">
          {t("networkServices.nodesOld", { nodes: away.join(", ") })}
        </p>
      )}
      {data.bridge === false && <p className="text-sm text-muted-foreground">{t("networkServices.noBridge")}</p>}

      {data.services.length === 0 && data.readAt !== null && (
        <EmptyState
          icon={<Server className="h-6 w-6" />}
          title={t("networkServices.none")}
          description={t("networkServices.noneHint")}
          className="py-10"
        />
      )}
      <ul className="space-y-2" aria-label={t("networkServices.title")}>
        {data.services.map((service) => (
          <li key={service.name}>
            <ServiceRow networkKey={networkKey} service={service} stale={stale} canChange={canChange} onChanged={refresh} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function ServiceRow({
  networkKey,
  service,
  stale,
  canChange,
  onChanged,
}: {
  networkKey: string;
  service: ServiceView;
  stale: boolean;
  canChange: boolean;
  onChanged: () => Promise<void>;
}) {
  const { t } = useLocale();
  const Icon = service.kind === "proxy" ? Waypoints : Server;
  const up = service.phase === "running" || service.phase === "inRound";
  return (
    <Card data-testid="service-row" className={cn((stale || service.old) && "border-dashed border-muted-foreground/50 bg-muted grayscale")}>
      <CardContent className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4">
        <span
          className={cn(
            "flex h-10 w-10 shrink-0 items-center justify-center rounded-full ring-2",
            up ? "bg-brand-muted text-brand ring-brand/40" : "bg-muted text-muted-foreground ring-border",
          )}
        >
          <Icon className="h-5 w-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1 basis-52">
          <div className="flex flex-wrap items-center gap-2">
            {isServiceName(service.name) ? (
              <Link
                href={serviceHref(networkKey, service.name)}
                className="focus-ring min-w-0 break-all rounded-sm font-medium underline-offset-4 hover:underline"
              >
                {service.name}
              </Link>
            ) : (
              // A name the panel's addresses do not take: shown, but it has no page.
              <span className="min-w-0 break-all font-medium">{service.name}</span>
            )}
            <PhaseBadge service={service} stale={stale || service.old} />
          </div>
          <p className="break-all text-sm text-muted-foreground">
            {t(service.static ? "networkServices.modeStatic" : "networkServices.modeRotating", { mode: service.task })}
          </p>
        </div>
        <dl className="flex gap-6 text-sm">
          <div className="min-w-16">
            <dt className="text-xs text-muted-foreground">{t("networkServices.node")}</dt>
            <dd className="break-all">{service.node?.name ?? "–"}</dd>
          </div>
          <div className="min-w-16">
            <dt className="text-xs text-muted-foreground">{t("networkServices.players")}</dt>
            <dd className="tabular-nums">{playersText(service)}</dd>
          </div>
        </dl>
        {canChange && isServiceName(service.name) && (
          <div className="ml-auto">
            <ServiceActions networkKey={networkKey} service={service} disabled={stale || service.old} compact onChanged={onChanged} />
          </div>
        )}
        {canChange && (
          <div className="basis-full empty:hidden">
            <ServiceActionsNote service={service} inList />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
