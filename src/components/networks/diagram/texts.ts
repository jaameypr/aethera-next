import { formatBytes } from "@/lib/formatters";
import type { TFunction } from "@/lib/i18n/index";
import type { NetworkNodeState, NetworkServiceState, NetworkState } from "@/lib/networks/state-types";
import { networkErrorText } from "../error-text";
import type { TaskView } from "./model";
import type { Tone } from "./picture";

/** The words the diagrams, the list and the side panel share, and the locale they are in. */
export interface Words {
  t: TFunction;
  locale: string;
}

const K = "networkDiagram";

/** A moment: the time, and the day when it was not today. */
export function whenText(ms: number, locale: string): string {
  const at = new Date(ms);
  const time: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString(locale, time)
    : at.toLocaleString(locale, { day: "2-digit", month: "2-digit", year: "numeric", ...time });
}

export function phaseText(service: NetworkServiceState, state: NetworkState, t: TFunction): string {
  // Without the Bridge module CloudNet only says that it runs, not that players may join.
  if (service.phase === "running" && state.bridge !== false && service.players === 0 && service.kind === "server") {
    return t(`${K}.phase.waiting`);
  }
  return t(`${K}.phase.${service.phase}`);
}

export const toneOf = (service: NetworkServiceState): Tone => service.phase;

export function countText(players: number, t: TFunction): string {
  return players === 1 ? t(`${K}.playersOne`) : t(`${K}.playersMany`, { count: players });
}

/** "12 / 50", or "12" without a known limit; null when nobody knows. */
export function fillText(service: NetworkServiceState): string | null {
  if (service.players === null) return null;
  return service.maxPlayers === null ? String(service.players) : `${service.players} / ${service.maxPlayers}`;
}

export function servicesText(count: number, t: TFunction): string {
  return count === 1 ? t(`${K}.servicesOne`) : t(`${K}.servicesMany`, { count });
}

/** "rotating · min. 2" */
export function taskText(task: TaskView, t: TFunction): string {
  const kind = t(task.static ? `${K}.static` : `${K}.rotating`);
  return task.minServices === null ? kind : `${kind} · ${t(`${K}.min`, { count: task.minServices })}`;
}

/** Whether a node is there: its runner, and its CloudNet beside it. */
export function connectionText(node: NetworkNodeState, { t, locale }: Words): string {
  if (node.connected) return t(node.cloudnetAlive === false ? `${K}.cloudnetAway` : `${K}.connected`);
  return node.disconnectedSince === null
    ? t(`${K}.disconnected`)
    : t(`${K}.disconnectedSince`, { time: whenText(node.disconnectedSince, locale) });
}

/** How a node is connected to the others of its cluster, in words: what the lines between the machines show. */
export function linkTexts(nodeId: string, state: NetworkState, t: TFunction): string[] {
  return (["connected", "apart", "joining", "unknown"] as const).flatMap((link) => {
    const others = state.links
      .filter((one) => one.state === link && one.nodes.includes(nodeId))
      .map(({ nodes: [a, b] }) => state.nodes.find((node) => node.id === (a === nodeId ? b : a))?.name)
      .filter((name) => name !== undefined);
    return others.length > 0 ? [t(`networkCluster.linkTo.${link}`, { nodes: others.join(", ") })] : [];
  });
}

export function memoryText(used: number, total: number, t: TFunction): string {
  return t(`${K}.ofTotal`, { used: formatBytes(Math.max(0, used), 1), total: formatBytes(total, 1) });
}

/** A node's load in a line; null before it said any. */
export function loadText(node: NetworkNodeState, { t, locale }: Words): string | null {
  if (!node.host) return null;
  const { memory, load, cores } = node.host;
  return [
    `${t(`${K}.memory`)} ${memoryText(memory.totalBytes - memory.availableBytes, memory.totalBytes, t)}`,
    t(`${K}.load`, { load: load[0].toLocaleString(locale, { maximumFractionDigits: 1 }), cores }),
  ].join(" · ");
}

/** Why CloudNet could not be read, by the state's code. */
export function problemText(problem: string, t: TFunction): string {
  return networkErrorText({ code: problem }, t, t("networkState.errors.failed"));
}
