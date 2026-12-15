"use client";

import type { ReactNode } from "react";
import { useLocale } from "@/context/locale-context";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { NetworkState } from "@/lib/networks/state-types";
import { isAway, isOld, machineSubject, machinesOf, nodeOf, playersByWay, playersOnline, serviceSubject, taskSubject, tasksOf, type TaskView } from "./model";
import type { Tone } from "./picture";
import { connectionText, countText, fillText, linkTexts, loadText, phaseText, servicesText, taskText, toneOf, type Words } from "./texts";

/**
 * What both diagrams show, as plain lists (#58): the machines, then the
 * proxies and the game modes with their services. For screen readers, for a
 * phone, and for who would rather read. A name opens the same facts as a box.
 */

const K = "networkDiagram";

const DOT: Record<Tone, string> = {
  running: "bg-brand",
  inRound: "bg-warning",
  starting: "bg-info animate-pulse-soft",
  stopping: "bg-muted-foreground animate-pulse-soft",
  stopped: "bg-muted-foreground",
  away: "bg-destructive",
};

/** The colour says it again, the text next to it says it. */
export function Dot({ tone }: { tone: Tone }) {
  return <span aria-hidden className={cn("inline-block h-2 w-2 shrink-0 rounded-full", DOT[tone])} />;
}

function Name({ id, onOpen, children }: { id: string; onOpen: (id: string) => void; children: string }) {
  return (
    <button
      type="button"
      title={children}
      onClick={() => onOpen(id)}
      className="focus-ring max-w-full cursor-pointer truncate rounded-sm text-left font-medium hover:underline"
    >
      {children}
    </button>
  );
}

function Section({ title, count, children }: { title: string; count: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-base font-semibold">{title}</h2>
        <span className="text-sm text-muted-foreground">{count}</span>
      </div>
      {children}
    </section>
  );
}

const ROWS = "material divide-y divide-border overflow-hidden rounded-xl";
const ROW = "flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 text-sm";
/** The dot stays with its name, also where a long one takes the whole line. */
const NAMED = "flex min-w-0 max-w-full items-center gap-3";

export function NetworkList({ state, onOpen }: { state: NetworkState; onOpen: (id: string) => void }) {
  const words = useLocale();
  const { t } = words;
  const machines = machinesOf(state);
  const tasks = tasksOf(state);
  const proxies = tasks.filter((task) => task.kind === "proxy");
  const modes = tasks.filter((task) => task.kind === "server");
  const online = playersOnline(state);
  // What the lines of the diagram say, where there is more than one proxy to come in through.
  const doors = proxies.flatMap((task) => task.services.map((s) => s.name));
  const way = playersByWay(
    state,
    new Map(doors.map((name) => [name, name])),
    new Map(modes.flatMap((mode) => mode.services.map((s) => [s.name, mode.name] as const))),
  );
  const throughOf = (task: TaskView) =>
    doors.length < 2
      ? []
      : doors.flatMap((proxy) => {
          const count = way(proxy, task.name);
          return count ? [t(`${K}.through`, { proxy, count })] : [];
        });

  return (
    <div className="space-y-6">
      {online !== null && (
        <p className="text-sm">
          {t(`${K}.players`)}: <span className="font-medium tabular-nums">{t(`${K}.online`, { count: online })}</span>
        </p>
      )}

      <Section title={t(`${K}.machines`)} count={t(`${K}.machinesCount`, { count: machines.length })}>
        <ul className={ROWS}>
          {machines.map((machine) => {
            const { node } = machine;
            const away = node !== null && isAway(node);
            const load = node ? loadText(node, words) : null;
            return (
              <li key={machine.id} className={ROW}>
                <span className={NAMED}>
                  <Dot tone={node && !away ? "running" : "away"} />
                  <Name id={machineSubject(machine.id)} onOpen={onOpen}>
                    {machine.name}
                  </Name>
                </span>
                {node?.local && <Badge variant="outline">{t(`${K}.local`)}</Badge>}
                {node?.draining && <Badge variant="outline">{t(`${K}.draining`)}</Badge>}
                <span className={away ? "text-warning" : "text-muted-foreground"}>
                  {node ? connectionText(node, words) : t(`${K}.unknownNode`)}
                </span>
                {load && <span className="text-muted-foreground">{load}</span>}
                {node && linkTexts(node.id, state, t).map((text) => (
                  <span key={text} className="break-words text-muted-foreground">
                    {text}
                  </span>
                ))}
                <span className="text-muted-foreground sm:ml-auto">{servicesText(machine.proxies.length + machine.servers.length, t)}</span>
              </li>
            );
          })}
        </ul>
      </Section>

      {[
        { title: t(`${K}.proxies`), list: proxies },
        { title: t(`${K}.modes`), list: modes },
      ].map(
        ({ title, list }) =>
          list.length > 0 && (
            <Section key={title} title={title} count={servicesText(list.reduce((sum, task) => sum + task.services.length, 0), t)}>
              <ul className="space-y-3">
                {list.map((task) => (
                  <li key={task.name} className={ROWS}>
                    {taskRows(task, throughOf(task), state, words, onOpen)}
                  </li>
                ))}
              </ul>
            </Section>
          ),
      )}
    </div>
  );
}

/** No component of its own: there may be hundreds, and each would take the whole state along. */
function taskRows(task: TaskView, through: string[], state: NetworkState, words: Words, onOpen: (id: string) => void) {
  const { t } = words;
  return (
    <>
      <div className={cn(ROW, "bg-muted")}>
        <h3 className="min-w-0">
          <Name id={taskSubject(task.name)} onOpen={onOpen}>
            {task.name}
          </Name>
        </h3>
        <span className="text-muted-foreground">{taskText(task, t)}</span>
        {task.maintenance && <Badge variant="outline">{t(`${K}.maintenance`)}</Badge>}
        {task.players !== null && <span className="tabular-nums text-muted-foreground sm:ml-auto">{countText(task.players, t)}</span>}
        {through.length > 0 && <span className="w-full text-xs text-muted-foreground">{through.join(" · ")}</span>}
      </div>
      {task.services.length === 0 ? (
        <p className="px-4 py-2.5 text-sm text-muted-foreground">{t(`${K}.noneRuns`)}</p>
      ) : (
        <ul className="divide-y divide-border">
          {task.services.map((service) => {
            const node = nodeOf(service, state);
            const fill = fillText(service);
            return (
              <li key={service.name} className={cn(ROW, (service.letGo || isOld(service, state)) && "text-muted-foreground")}>
                <span className={NAMED}>
                  <Dot tone={service.old || (node && isAway(node)) ? "away" : toneOf(service)} />
                  <Name id={serviceSubject(service.name)} onOpen={onOpen}>
                    {service.name}
                  </Name>
                </span>
                <span className="text-muted-foreground">{phaseText(service, state, t)}</span>
                {fill && <span className="tabular-nums">{t(`${K}.playersFill`, { fill })}</span>}
                <span className="text-muted-foreground sm:ml-auto">
                  {node === null ? service.cloudnetNode : isAway(node) ? `${node.name}, ${connectionText(node, words)}` : node.name}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
