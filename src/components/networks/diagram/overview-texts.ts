import type { OverviewMachine, OverviewNetwork, Overview } from "./overview";
import type { Tone } from "./picture";
import { countText, servicesText, whenText, type Words } from "./texts";

const K = "networkDiagram.overview";

export const CONNECTION_TONES: Record<OverviewMachine["connection"], Tone> = {
  connected: "running",
  unserved: "inRound",
  silent: "inRound",
  away: "away",
  waiting: "starting",
};

/** What a machine's runner connection is like. */
export function connectionWords(machine: OverviewMachine, { t, locale }: Words): string {
  switch (machine.connection) {
    case "connected":
      return t("networkDiagram.connected");
    case "silent":
      return t(`${K}.silent`);
    case "unserved":
      return t(`${K}.unserved`);
    case "waiting":
      return t(`${K}.waiting`);
    case "away":
      return machine.since === null
        ? t("networkDiagram.disconnected")
        : t("networkDiagram.disconnectedSince", { time: whenText(machine.since, locale) });
  }
}

/** A number that may be the last that was known: then it says so. */
const maybeOld = (text: string, old: boolean, t: Words["t"]) => (old ? t(`${K}.lastKnown`, { what: text }) : text);

/** How many run on it; empty when nobody knows. */
export function countWords(machine: OverviewMachine | Overview["local"], { t }: Words): string {
  if (machine.servers === null) return "";
  if ("cloudnet" in machine && machine.cloudnet) return maybeOld(servicesText(machine.servers, t), machine.old, t);
  return machine.servers === 1 ? t(`${K}.serversOne`) : t(`${K}.serversMany`, { count: machine.servers });
}

/** The panel's own machine has no connection to speak of. */
export function localLine(local: Overview["local"], words: Words): string {
  return [...(local.switchedOff ? [words.t(`${K}.switchedOff`)] : []), countWords(local, words)].filter(Boolean).join(" · ");
}

/** "connected · 3 servers" */
export function machineLine(machine: OverviewMachine, words: Words): string {
  return [connectionWords(machine, words), countWords(machine, words)].filter(Boolean).join(" · ");
}

export function networkLine(network: OverviewNetwork, { t }: Words): string {
  const count = network.machines.length;
  const nodes = count === 0 ? t(`${K}.nodesNone`) : count === 1 ? t(`${K}.nodesOne`) : t(`${K}.nodesMany`, { count });
  return network.players === null ? nodes : `${nodes} · ${maybeOld(countText(network.players, t), network.old, t)}`;
}
