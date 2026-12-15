"use client";

import { useMemo } from "react";
import dynamic from "next/dynamic";
import { List, Network } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useLocale } from "@/context/locale-context";
import { useMediaQuery, useStoredText } from "@/lib/hooks/use-client-store";
import { Dot } from "./network-list";
import { overviewOf, type Overview, type OverviewMachine, type OverviewNetworkRow, type OverviewNodeRow } from "./overview";
import { connectionWords, countWords, localLine, networkLine } from "./overview-texts";

const K = "networkDiagram.overview";

const OverviewCanvas = dynamic(() => import("./overview-canvas"), {
  ssr: false,
  loading: () => <Skeleton className="h-full w-full rounded-2xl" />,
});

/**
 * The global overview on Admin → Nodes (#58): the panel, its networks and
 * every machine, with how each runner is connected. It only shows; the cards
 * under it are where a node is changed. `nodes` is the page's own list, so
 * it is as fresh as those cards.
 */
export function NodesOverview({
  local,
  nodes,
  networks,
}: {
  local: { serverCount?: number; switchedOff?: boolean };
  nodes: readonly OverviewNodeRow[];
  networks: readonly OverviewNetworkRow[];
}) {
  const { t } = useLocale();
  const overview = useMemo(() => overviewOf(local, nodes, networks), [local, nodes, networks]);
  const [stored, store] = useStoredText("aethera:nodes-overview-view");
  const narrow = useMediaQuery("(max-width: 767px)");
  const view = stored === "list" || stored === "diagram" ? stored : narrow ? "list" : "diagram";

  const machines = overview.networks.reduce((sum, n) => sum + Math.max(1, n.machines.length), 0) + overview.serverNodes.length;
  // Nothing but this machine: there is nothing to see in a picture of it.
  if (machines === 0) return null;

  return (
    <section aria-labelledby="nodes-overview-title">
      <Tabs value={view} onValueChange={store} className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="nodes-overview-title" className="text-base font-semibold">
            {t(`${K}.title`)}
          </h2>
          <TabsList aria-label={t("networkDiagram.views")}>
            <TabsTrigger value="diagram">
              <Network aria-hidden />
              {t(`${K}.diagram`)}
            </TabsTrigger>
            <TabsTrigger value="list">
              <List aria-hidden />
              {t("networkDiagram.view.list")}
            </TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value={view} className="mt-0">
          {view === "list" ? (
            <OverviewList overview={overview} />
          ) : (
            <div
              className="material overflow-hidden rounded-2xl"
              // As high as it has machines, so that a small one is not lost in an empty field.
              style={{ height: `min(${Math.max(14, (machines + 1) * 4.75 + 3)}rem, 60dvh)` }}
            >
              <OverviewCanvas overview={overview} />
            </div>
          )}
        </TabsContent>
      </Tabs>
    </section>
  );
}

function OverviewList({ overview }: { overview: Overview }) {
  const words = useLocale();
  const { t } = words;
  const machine = (m: OverviewMachine) => (
    <li key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
      <Dot tone={m.connection === "connected" ? "running" : m.connection === "waiting" ? "starting" : m.connection === "unserved" ? "inRound" : "away"} />
      <span className="font-medium">{m.name}</span>
      {m.forced && <Badge variant="outline">{t("networkDiagram.local")}</Badge>}
      <span className={m.connection === "away" ? "text-warning" : "text-muted-foreground"}>{connectionWords(m, words)}</span>
      <span className="text-muted-foreground sm:ml-auto">{countWords(m, words)}</span>
    </li>
  );
  return (
    <ul className="space-y-3">
      {overview.networks.map((network) => (
        <li key={network.id} className="material overflow-hidden rounded-xl">
          <p className="flex flex-wrap gap-x-3 bg-muted px-4 py-2.5 text-sm">
            <span className="font-medium">{network.name || t(`${K}.unknownNetwork`)}</span>
            <span className="text-muted-foreground">{networkLine(network, words)}</span>
          </p>
          {network.machines.length > 0 && <ul className="divide-y divide-border">{network.machines.map(machine)}</ul>}
        </li>
      ))}
      <li className="material overflow-hidden rounded-xl">
        <p className="bg-muted px-4 py-2.5 text-sm font-medium">{t(`${K}.serverHosts`)}</p>
        <ul className="divide-y divide-border">
          <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
            <Dot tone={overview.local.switchedOff ? "stopped" : "running"} />
            <span className="font-medium">{t(`${K}.localHost`)}</span>
            <span className="text-muted-foreground sm:ml-auto">{localLine(overview.local, words)}</span>
          </li>
          {overview.serverNodes.map(machine)}
        </ul>
      </li>
    </ul>
  );
}
