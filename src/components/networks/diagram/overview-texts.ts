import type { OverviewMachine, OverviewNetwork, Overview } from "./overview";
import { countText, servicesText, whenText, type Words } from "./texts";

const K = "networkDiagram.overview";

/** What a machine's runner connection is like. */
export function connectionWords(machine: OverviewMachine, { t, locale }: Words): string {
  switch (machine.connection) {
    case "connected":
      return t("networkDiagram.connected");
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

/** How many run on it; empty when nobody knows. */
export function countWords(machine: OverviewMachine | Overview["local"], { t }: Words): string {
  if (machine.servers === null) return "";
  if ("cloudnet" in machine && machine.cloudnet) return servicesText(machine.servers, t);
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
  return network.players === null ? nodes : `${nodes} · ${countText(network.players, t)}`;
}
