"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/context/locale-context";
import { formatBytes } from "@/lib/formatters";
import type { NetworkTabId } from "@/lib/networks/tabs";
import { networkTabHref } from "@/lib/networks/tabs";
import type { NetworkState } from "@/lib/networks/state-types";
import { isAway, machineSubject, nodeOf, playersOnline, serviceSubject, tasksOf, taskSubject, type MachineView, type ShownService, type Subject, type TaskView } from "./model";
import { connectionText, countText, fillText, linkTexts, memoryText, phaseText, servicesText, whenText } from "./texts";

/**
 * What is in the side panel after a click on a box (#58): facts, a service's
 * last log lines, and a link to the page where something can be done.
 * Nothing in here changes the network. Every text of CloudNet, a plugin or a
 * player is a text child, never markup.
 */

const K = "networkDiagram";

/** What the side panel needs to know of the page around it. */
export interface DetailsContext {
  networkKey: string;
  state: NetworkState;
  /** The tabs this user has in this network: a page that is not among them is not linked. */
  tabs: readonly NetworkTabId[];
  /** Holds network.console here: may read what a service writes. */
  canReadLog: boolean;
  onOpen: (id: string) => void;
}

export function subjectTitle(subject: Subject, t: (key: string) => string): string {
  switch (subject.kind) {
    case "service":
      return subject.service.name;
    case "task":
      return subject.task.name;
    case "machine":
      return subject.machine.name;
    case "modes":
      return t(`${K}.modes`);
    case "players":
      return t(`${K}.players`);
  }
}

export function Details({ subject, context }: { subject: Subject; context: DetailsContext }) {
  switch (subject.kind) {
    case "service":
      return <ServiceDetails service={subject.service} context={context} />;
    case "task":
      return <TaskDetails task={subject.task} context={context} />;
    case "machine":
      return <MachineDetails machine={subject.machine} context={context} />;
    case "modes":
      return <ModesDetails tasks={subject.tasks} context={context} />;
    case "players":
      return <PlayersDetails context={context} />;
  }
}

/** Facts, one below the other; one without a value is left out. */
function Facts({ rows }: { rows: [name: string, value: ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5 text-sm">
      {rows
        .filter(([, value]) => value !== null && value !== "")
        .map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-muted-foreground">{name}</dt>
            <dd className="break-words text-right tabular-nums">{value}</dd>
          </div>
        ))}
    </dl>
  );
}

function OpenLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button asChild variant="outline" size="sm" className="w-full">
      <Link href={href}>
        {children}
        <ArrowRight className="ml-1 h-4 w-4" />
      </Link>
    </Button>
  );
}

/** A word that opens another box's facts in the panel. */
function Jump({ to, onOpen, children }: { to: string; onOpen: (id: string) => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(to)}
      className="focus-ring max-w-full cursor-pointer truncate rounded-sm underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-foreground"
    >
      {children}
    </button>
  );
}

/** The services of a game mode or a machine, each with what it does. */
function Services({ services, context }: { services: readonly ShownService[]; context: DetailsContext }) {
  const { t } = useLocale();
  if (services.length === 0) return <p className="text-sm text-muted-foreground">{t(`${K}.noServers`)}</p>;
  return (
    <ul className="space-y-1 text-sm">
      {services.map((service) => (
        <li key={service.name} className="flex items-baseline justify-between gap-3">
          <Jump to={serviceSubject(service.name)} onOpen={context.onOpen}>
            {service.name}
          </Jump>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {[fillText(service), phaseText(service, context.state, t)].filter(Boolean).join(" · ")}
          </span>
        </li>
      ))}
    </ul>
  );
}

function ServiceDetails({ service, context }: { service: ShownService; context: DetailsContext }) {
  const { t, locale } = useLocale();
  const { state, networkKey, tabs, canReadLog, onOpen } = context;
  const node = nodeOf(service, state);
  const away = node !== null && isAway(node);
  // A service says these when it wants to (a player joins, say), not when they change.
  const reported: [string, string][] = [
    ...(service.phase === "inRound" ? [[t(`${K}.facts.round`), t(`${K}.phase.inRound`)] as [string, string]] : []),
    ...(service.memory ? [[t(`${K}.memory`), memoryText(service.memory.usedBytes, service.memory.maxBytes, t)] as [string, string]] : []),
    ...(service.cpuPercent === null
      ? []
      : [[t(`${K}.facts.cpu`), `${service.cpuPercent.toLocaleString(locale, { maximumFractionDigits: 1 })} %`] as [string, string]]),
  ];
  return (
    <div className="space-y-4">
      {away && (
        <p className="text-sm text-warning">{t(node.connected ? `${K}.lastKnownCloudnet` : `${K}.lastKnownOf`, { node: node.name })}</p>
      )}
      {service.letGo && <p className="text-sm text-muted-foreground">{t("networkServices.notListed")}</p>}
      {!away && service.phase === "starting" && (
        <p className="rounded-lg bg-info-muted px-3 py-2 text-sm">{t(`${K}.startingHint`)}</p>
      )}
      <Facts
        rows={[
          // A round is what it last said, so that stands below.
          [t(`${K}.facts.state`), service.phase === "inRound" ? t(`${K}.phase.running`) : phaseText(service, state, t)],
          [t(`${K}.facts.players`), fillText(service)],
          [t(`${K}.facts.mode`), <Jump key="task" to={taskSubject(service.task)} onOpen={onOpen}>{service.task}</Jump>],
          [t(`${K}.facts.kind`), t(service.static ? `${K}.staticLong` : `${K}.rotatingLong`)],
          [
            t(`${K}.facts.node`),
            node ? <Jump key="node" to={machineSubject(node.id)} onOpen={onOpen}>{node.name}</Jump> : service.cloudnetNode,
          ],
          [t(`${K}.facts.since`), service.startedAt === null ? null : whenText(service.startedAt, locale)],
          [t(`${K}.facts.port`), service.port === null ? null : String(service.port)],
          [t(`${K}.facts.motd`), service.motd],
        ]}
      />
      {reported.length > 0 && (
        <section className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">{t(`${K}.reported`)}</h3>
          <Facts rows={reported} />
          <p className="text-xs text-muted-foreground">{t(`${K}.reportedHint`)}</p>
        </section>
      )}
      {canReadLog && !away && service.phase !== "stopped" && (
        <LastLines key={`${service.name}:${service.uniqueId}`} networkKey={networkKey} name={service.name} />
      )}
      {tabs.includes("services") && (
        <OpenLink href={`${networkTabHref(networkKey, "services")}/${encodeURIComponent(service.name)}`}>{t(`${K}.open`)}</OpenLink>
      )}
    </div>
  );
}

function TaskDetails({ task, context }: { task: TaskView; context: DetailsContext }) {
  const { t } = useLocale();
  return (
    <div className="space-y-4">
      <Facts
        rows={[
          [t(`${K}.facts.kind`), t(task.static ? `${K}.staticLong` : `${K}.rotatingLong`)],
          [t(`${K}.facts.min`), task.minServices === null ? null : String(task.minServices)],
          [t(`${K}.facts.players`), task.players === null ? null : String(task.players)],
          [t(`${K}.facts.groups`), task.groups.join(", ")],
          [t(`${K}.facts.maintenance`), task.maintenance ? t(`${K}.yes`) : null],
        ]}
      />
      <Services services={task.services} context={context} />
      {context.tabs.includes("services") && (
        <OpenLink href={networkTabHref(context.networkKey, "services")}>{t(`${K}.openServices`)}</OpenLink>
      )}
    </div>
  );
}

/** The game modes the diagram has no box for. */
function ModesDetails({ tasks, context }: { tasks: readonly TaskView[]; context: DetailsContext }) {
  const { t } = useLocale();
  return (
    <ul className="space-y-1 text-sm">
      {tasks.map((task) => (
        <li key={task.name} className="flex items-baseline justify-between gap-3">
          <Jump to={taskSubject(task.name)} onOpen={context.onOpen}>
            {task.name}
          </Jump>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {[servicesText(task.services.length, t), task.players === null ? null : countText(task.players, t)].filter(Boolean).join(" · ")}
          </span>
        </li>
      ))}
    </ul>
  );
}

function MachineDetails({ machine, context }: { machine: MachineView; context: DetailsContext }) {
  const { t, locale } = useLocale();
  const { node } = machine;
  const host = node?.host ?? null;
  return (
    <div className="space-y-4">
      {node === null && <p className="text-sm text-muted-foreground">{t(`${K}.unknownNodeLong`)}</p>}
      {node && (
        <Facts
          rows={[
            [t(`${K}.facts.state`), connectionText(node, { t, locale })],
            [t("networkCluster.line.connected"), linkTexts(node.id, context.state, t).join(". ")],
            [t(`${K}.facts.place`), node.local ? t(`${K}.localLong`) : null],
            [t(`${K}.facts.draining`), node.draining ? t(`${K}.drainingLong`) : null],
            [t(`${K}.memory`), host && memoryText(host.memory.totalBytes - host.memory.availableBytes, host.memory.totalBytes, t)],
            [t(`${K}.facts.load`), host && host.load.map((n) => n.toLocaleString(locale, { maximumFractionDigits: 2 })).join("  ")],
            [t(`${K}.facts.cores`), host && String(host.cores)],
            [t(`${K}.facts.disk`), host && t(`${K}.freeOf`, { free: formatBytes(host.disk.freeBytes, 1), total: formatBytes(host.disk.totalBytes, 1) })],
            [t(`${K}.facts.cloudnet`), node.cloudnetVersion],
          ]}
        />
      )}
      <Services services={[...machine.proxies, ...machine.servers]} context={context} />
      {node && <OpenLink href={networkTabHref(context.networkKey, "nodes")}>{t(`${K}.openNodes`)}</OpenLink>}
    </div>
  );
}

/** Names in the panel; the Players tab has them all. */
const NAMES_MAX = 50;

function PlayersDetails({ context }: { context: DetailsContext }) {
  const { t } = useLocale();
  const { state, networkKey, tabs } = context;
  const online = playersOnline(state);
  const names = state.players ?? [];
  const proxies = tasksOf(state).flatMap((task) => (task.kind === "proxy" ? task.services : []));
  return (
    <div className="space-y-4">
      {online === null ? (
        <p className="text-sm text-muted-foreground">{t(`${K}.noBridge`)}</p>
      ) : (
        <Facts
          rows={[
            [t(`${K}.facts.online`), String(online)],
            ...proxies.map((proxy): [string, string | null] => [proxy.name, fillText(proxy)]),
          ]}
        />
      )}
      {names.length > 0 && (
        <ul className="space-y-1 text-sm">
          {names.slice(0, NAMES_MAX).map((player) => (
            <li key={player.uniqueId} className="flex justify-between gap-3">
              <span className="truncate">{player.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{player.server}</span>
            </li>
          ))}
          {names.length > NAMES_MAX && (
            // All there are, also those the list of names has no room for.
            <li className="text-muted-foreground">{t(`${K}.more`, { count: Math.max(online ?? 0, names.length) - NAMES_MAX })}</li>
          )}
        </ul>
      )}
      {tabs.includes("players") && <OpenLink href={networkTabHref(networkKey, "players")}>{t(`${K}.openPlayers`)}</OpenLink>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// A service's last log lines
// ---------------------------------------------------------------------------

const LINES_MAX = 12;
const LINE_LENGTH_MAX = 400;
const LOG_EVERY_MS = 10_000;

/** The last lines of an answer of the log route; null when it has none. */
function linesOf(body: unknown): string[] | null {
  const lines = body !== null && typeof body === "object" ? (body as { lines?: unknown }).lines : null;
  if (!Array.isArray(lines)) return null;
  return lines
    .filter((line): line is string => typeof line === "string")
    .slice(-LINES_MAX)
    .map((line) => line.slice(0, LINE_LENGTH_MAX));
}

/** Asked when the panel opens and now and then while it is; whoever wants to follow it opens the service's page. */
function LastLines({ networkKey, name }: { networkKey: string; name: string }) {
  const { t } = useLocale();
  const [lines, setLines] = useState<string[] | "waiting" | "unreadable">("waiting");
  useEffect(() => {
    const ask = new AbortController();
    const load = async () => {
      if (document.visibilityState === "hidden") return;
      try {
        const res = await fetch(`/api/networks/${encodeURIComponent(networkKey)}/services/${encodeURIComponent(name)}/log`, {
          cache: "no-store",
          signal: ask.signal,
        });
        const said = res.ok ? linesOf(await res.json().catch(() => null)) : null;
        if (!ask.signal.aborted) setLines(said ?? "unreadable");
      } catch {
        if (!ask.signal.aborted) setLines("unreadable");
      }
    };
    void load();
    const timer = setInterval(() => void load(), LOG_EVERY_MS);
    return () => {
      ask.abort();
      clearInterval(timer);
    };
  }, [networkKey, name]);

  return (
    <section className="space-y-1.5">
      <h3 className="text-xs font-medium text-muted-foreground">{t(`${K}.log.title`)}</h3>
      {typeof lines === "string" || lines.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t(`${K}.log.${typeof lines === "string" ? lines : "empty"}`)}</p>
      ) : (
        <pre
          tabIndex={0}
          aria-label={t(`${K}.log.title`)}
          className="focus-ring max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-well p-2.5 font-mono text-[11px] leading-relaxed text-well-foreground"
        >
          {lines.join("\n")}
        </pre>
      )}
    </section>
  );
}
