"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { AlertTriangle, Boxes, Info, Layers, List, ServerCog, Waypoints, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useLocale } from "@/context/locale-context";
import { useMediaQuery } from "@/lib/hooks/use-client-store";
import { onlyOnPanelMachine } from "@/lib/networks/first-steps";
import type { NetworkState } from "@/lib/networks/state-types";
import { networkTabHref, type NetworkTabId } from "@/lib/networks/tabs";
import { cn } from "@/lib/utils";
import { NetworkFirstSteps } from "../network-first-steps";
import { Details, subjectTitle, type DetailsContext } from "./details";
import { isEmpty, LINES_OF_MANY, MACHINES_IN_DETAIL, machinesOf, playersOnline, subjectOf, type Places } from "./model";
import { Dot, NetworkList } from "./network-list";
import { connectionText, problemText, whenText } from "./texts";
import { useNetworkState, type Ended } from "./use-network-state";
import { useNetworkView, type NetworkView } from "./use-view";

const K = "networkDiagram";

const loading = () => <Skeleton className="h-full w-full rounded-2xl" />;
/** Brings the diagram library with it, so only who looks at a diagram loads it. */
const NetworkCanvas = dynamic(() => import("./network-canvas"), { ssr: false, loading });

const VIEWS: { id: NetworkView; icon: typeof List }[] = [
  { id: "logical", icon: Waypoints },
  { id: "physical", icon: ServerCog },
  { id: "list", icon: List },
];

/**
 * The start page of a network (#58): its live state as a diagram of what
 * there is, as one of where it runs, or as a plain list. It only shows: what
 * changes something is on the other tabs, and the side panel links there.
 */
export function NetworkDiagram({
  networkKey,
  userId,
  tabs,
  canReadLog,
}: {
  networkKey: string;
  /** Whose chosen view it is. */
  userId: string;
  /** The tabs this user has in this network. */
  tabs: readonly NetworkTabId[];
  canReadLog: boolean;
}) {
  const { t, locale } = useLocale();
  const { shown, ended, connected, again } = useNetworkState(networkKey);
  const [view, setView] = useNetworkView(userId);
  const [open, setOpen] = useState<string | null>(null);
  const state = shown?.state ?? null;

  // Without the right or the login nothing of the network is left on the page.
  if (ended && (!state || ended.why === "access" || ended.why === "login")) return <EndedNote ended={ended} again={again} />;
  if (!state || !shown) {
    return (
      <div role="status" className="space-y-3">
        <p className="text-sm text-muted-foreground">{t(`${K}.loading`)}</p>
        <Skeleton className="h-[26rem] rounded-2xl" />
      </div>
    );
  }
  if (state.nodes.length === 0) {
    return (
      <EmptyState
        icon={<ServerCog className="h-6 w-6" />}
        title={t(`${K}.noNode`)}
        description={t(`${K}.noNodeHint`)}
        action={<LinkButton href={networkTabHref(networkKey, "nodes")}>{t(`${K}.openNodes`)}</LinkButton>}
      />
    );
  }

  const live = connected && ended === null && !state.stale;
  const context: DetailsContext = { networkKey, state, tabs, canReadLog, onOpen: setOpen };
  const nothingRead = state.readAt === null;
  const empty = isEmpty(state);

  return (
    <Tabs value={view} onValueChange={(next) => setView(next as NetworkView)} className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList aria-label={t(`${K}.views`)}>
          {VIEWS.map(({ id, icon: Icon }) => (
            <TabsTrigger key={id} value={id}>
              <Icon aria-hidden />
              {t(`${K}.view.${id}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        {/* Connected, and nothing known: the note under it says why. */}
        {!(connected && state.readAt === null) && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className={cn("h-2 w-2 rounded-full", live ? "bg-brand" : "bg-muted-foreground")} />
            {live
              ? t(`${K}.live`)
              : state.readAt === null
                ? t(`${K}.connecting`)
                : t(`${K}.asOf`, { time: whenText(state.readAt, locale) })}
          </p>
        )}
      </div>

      {ended && <EndedNote ended={ended} again={again} />}
      <Notes state={state} connected={connected || ended !== null} />

      <TabsContent value={view} className="mt-0">
        {view === "list" ? (
          <div className="space-y-6">
            <NetworkList state={state} onOpen={setOpen} />
            {empty && <EmptyNetwork networkKey={networkKey} canUseConsole={tabs.includes("console")} local={onlyOnPanelMachine(state.nodes)} />}
          </div>
        ) : nothingRead && view === "logical" ? (
          <EmptyState icon={<Layers className="h-6 w-6" />} title={t(`${K}.nothingRead`)} description={t(`${K}.nothingReadHint`)} />
        ) : empty && view === "logical" ? (
          <EmptyNetwork networkKey={networkKey} canUseConsole={tabs.includes("console")} local={onlyOnPanelMachine(state.nodes)} />
        ) : (
          <Board state={state} places={shown.places} view={view} open={open} context={context} onClose={() => setOpen(null)} />
        )}
      </TabsContent>

      {view === "list" && <DetailsDialog open={open} context={context} onClose={() => setOpen(null)} />}
    </Tabs>
  );
}

function LinkButton({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Button asChild>
      <Link href={href}>{children}</Link>
    </Button>
  );
}

/** CloudNet runs, and has no game mode yet: where one is made, and how to begin. */
function EmptyNetwork({ networkKey, canUseConsole, local }: { networkKey: string; canUseConsole: boolean; local: boolean }) {
  const { t } = useLocale();
  return (
    <div className="space-y-4">
      <EmptyState
        icon={<Boxes className="h-6 w-6" />}
        title={t(`${K}.empty`)}
        description={t(canUseConsole ? `${K}.emptyHint` : `${K}.emptyHintAsk`)}
        action={
          canUseConsole ? <LinkButton href={networkTabHref(networkKey, "console")}>{t(`${K}.openConsole`)}</LinkButton> : undefined
        }
      />
      <NetworkFirstSteps networkKey={networkKey} canUseConsole={canUseConsole} local={local} />
    </div>
  );
}

function EndedNote({ ended, again }: { ended: Ended; again: () => void }) {
  const { t } = useLocale();
  return (
    <div role="alert" className="material flex flex-wrap items-center gap-3 rounded-xl px-4 py-3 text-sm">
      <AlertTriangle className="h-4 w-4 shrink-0 text-warning" />
      <span className="min-w-0 flex-1">
        {t(`${K}.ended.${ended.why}`, ended.why === "refused" ? { status: ended.status } : undefined)}
      </span>
      {ended.why !== "access" && (
        <Button type="button" variant="outline" size="sm" onClick={again}>
          {t(`${K}.again`)}
        </Button>
      )}
    </div>
  );
}

/** Nodes that are away, named in the note about them. */
const AWAY_NAMED = 3;

/** What one has to know to read the picture right: how old it is, which machine is away, why a number is missing. */
function Notes({ state, connected }: { state: NetworkState; connected: boolean }) {
  const { t, locale } = useLocale();
  const notes: { id: string; text: string; warn: boolean }[] = [];
  if (!connected) notes.push({ id: "panel", text: t(`${K}.panelAway`), warn: true });
  if (state.stale) {
    notes.push({
      id: "stale",
      warn: true,
      text: [
        problemText(state.problem ?? "FAILED", t),
        ...(state.readAt === null ? [] : [t(`${K}.lastKnown`, { time: whenText(state.readAt, locale) })]),
      ].join(" "),
    });
  } else if (state.problem) {
    notes.push({ id: "part", warn: true, text: `${t(`${K}.partUnread`)} ${problemText(state.problem, t)}` });
  }
  // A CloudNet that does not answer is what makes the state stale, where no other one does.
  const away = state.nodes.filter((node) => !node.connected || (!state.stale && node.cloudnetAlive === false));
  if (away.length > 0) {
    notes.push({
      id: "away",
      warn: true,
      text: [
        ...away.slice(0, AWAY_NAMED).map((node) => `${node.name}: ${connectionText(node, { t, locale })}.`),
        ...(away.length > AWAY_NAMED ? [`${t(`${K}.more`, { count: away.length - AWAY_NAMED })}.`] : []),
        // Of a stale state the note above says it, for everything.
        ...(state.stale || state.readAt === null ? [] : [t(`${K}.awayHint`)]),
      ].join(" "),
    });
  }
  if (state.bridge === false) notes.push({ id: "bridge", warn: false, text: t(`${K}.noBridge`) });

  // Always there, so that a screen reader says what comes into it.
  return (
    <div role="status" className="space-y-2 empty:!mt-0">
      {notes.map(({ id, text, warn }) => (
        <p
          key={id}
          className={cn(
            "flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm",
            warn ? "border-warning/40 bg-warning-muted" : "border-border bg-card",
          )}
        >
          {warn ? (
            <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          ) : (
            <Info aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 break-words">{text}</span>
        </p>
      ))}
    </div>
  );
}

/** The diagram, its side panel and what its colours mean. */
function Board({
  state,
  places,
  view,
  open,
  context,
  onClose,
}: {
  state: NetworkState;
  places: Places;
  view: "logical" | "physical";
  open: string | null;
  context: DetailsContext;
  onClose: () => void;
}) {
  const wide = useMediaQuery("(min-width: 1024px)");
  return (
    <div className="space-y-3">
      <div className="material relative h-[clamp(22rem,64dvh,46rem)] overflow-hidden rounded-2xl">
        {/* A view of its own for each: the other one's zoom does not fit it. */}
        <NetworkCanvas key={view} state={state} places={places} view={view} open={open} onOpen={context.onOpen} panelOver={wide} />
        {wide && open !== null && <SidePanel open={open} context={context} onClose={onClose} />}
      </div>
      {!wide && <DetailsDialog open={open} context={context} onClose={onClose} />}
      <Legend
        players={playersOnline(state) !== null}
        cluster={view === "physical" && state.links.length > 0}
        busiest={view === "physical" && machinesOf(state).length > MACHINES_IN_DETAIL}
      />
    </div>
  );
}

function Legend({ players, cluster, busiest }: { players: boolean; cluster: boolean; busiest: boolean }) {
  const { t } = useLocale();
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-xs text-muted-foreground">
      {(["running", "inRound", "starting", "stopped"] as const).map((tone) => (
        <span key={tone} className="inline-flex items-center gap-1.5">
          <Dot tone={tone} />
          {t(`${K}.phase.${tone}`)}
        </span>
      ))}
      {players && <span>{t(`${K}.legendLines`)}</span>}
      {busiest && <span>{t(`${K}.legendBusiest`, { count: LINES_OF_MANY })}</span>}
      {cluster && <span>{t(`${K}.legendCluster`)}</span>}
      <span className="hidden md:inline">{t(`${K}.legendMove`)}</span>
    </div>
  );
}

/** Beside the diagram: the facts of the box that was clicked. Escape closes it. */
function SidePanel({ open, context, onClose }: { open: string; context: DetailsContext; onClose: () => void }) {
  const { t } = useLocale();
  const subject = subjectOf(open, context.state);
  const panel = useRef<HTMLElement>(null);
  /** The box that was clicked last. */
  const box = useRef<Element | null>(null);

  // Keyboard and screen reader go along into the panel, and back to the box after it.
  useEffect(() => {
    const at = document.activeElement;
    if (!panel.current?.contains(at)) box.current = at;
    panel.current?.focus({ preventScroll: true });
  }, [open]);
  useEffect(
    () => () => {
      if (box.current instanceof HTMLElement && box.current.isConnected) box.current.focus({ preventScroll: true });
    },
    [],
  );

  return (
    <aside
      ref={panel}
      tabIndex={-1}
      aria-label={subject ? subjectTitle(subject, t) : t(`${K}.gone`)}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
      className="glass-thick absolute inset-y-3 right-3 z-10 flex w-80 animate-fade-in flex-col gap-4 overflow-y-auto rounded-xl p-4 outline-none"
    >
      <div className="flex items-start justify-between gap-2">
        <h2 className="min-w-0 break-words font-semibold">{subject ? subjectTitle(subject, t) : t(`${K}.gone`)}</h2>
        <Button type="button" variant="ghost" size="icon" aria-label={t(`${K}.close`)} onClick={onClose} className="-mr-1.5 -mt-1.5 h-8 w-8 shrink-0">
          <X className="h-4 w-4" />
        </Button>
      </div>
      {subject ? <Details subject={subject} context={context} /> : <p className="text-sm text-muted-foreground">{t(`${K}.goneHint`)}</p>}
    </aside>
  );
}

/** The same facts where there is no room beside: on a phone, and for the list. */
function DetailsDialog({ open, context, onClose }: { open: string | null; context: DetailsContext; onClose: () => void }) {
  const { t } = useLocale();
  const subject = open === null ? null : subjectOf(open, context.state);
  return (
    <Dialog open={open !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="break-words">{subject ? subjectTitle(subject, t) : t(`${K}.gone`)}</DialogTitle>
          <DialogDescription className={subject ? "sr-only" : undefined}>{t(subject ? `${K}.factsOnly` : `${K}.goneHint`)}</DialogDescription>
        </DialogHeader>
        {subject && <Details subject={subject} context={context} />}
      </DialogContent>
    </Dialog>
  );
}
