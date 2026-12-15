import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type INetwork } from "@/lib/db/models/network";
import { NodeModel, type INode } from "@/lib/db/models/node";
import { panelEngineId } from "@/lib/hosts";
import type { LocalPorts } from "@/host/rules/local-node";

/**
 * The one CloudNet node that may run on the panel's own machine (#64).
 *
 * A node is marked at its enrollment, with the id of the Docker the panel ran
 * in then. It is local only while that is the panel's Docker: a move takes
 * the database along but not the machine, so the old node is an ordinary one
 * then, and the new machine's place is free.
 */

export interface LocalNode extends LocalPorts {
  id: string;
  /** false: revoked. CloudNet may still run there, so its ports stay kept until it is removed, or until another one is installed there, which only works once it is gone. */
  live: boolean;
  name: string;
  networkId: string;
  memoryMaxMb: number;
  /** The host ids that are the panel's machine: "local", and a servers runner's node there. */
  hosts: string[];
}

type Marked = Pick<INode, "_id" | "name" | "network" | "local" | "state">;

/**
 * Whether a node's mark is of the Docker the panel runs in now (`engine`).
 * When Docker does not say which that is (null), a marked node counts: its
 * ports stay kept.
 */
export function isMarkedLocal(node: Pick<INode, "local">, engine: string | null): boolean {
  if (!node.local?.engine) return false;
  return engine === null || node.local.engine === engine;
}

/** The node on the panel's machine now, or null. Docker is asked only when a node has a mark at all. */
export async function localNode(): Promise<LocalNode | null> {
  await connectDB();
  const marked = await NodeModel.find({
    role: "cloudnet",
    state: { $ne: "removed" },
    "local.engine": { $type: "string" },
  })
    .select("name network local state")
    // The newest first: which one counts while Docker does not answer, after a move of the panel.
    .sort({ "local.at": -1 })
    .lean<Marked[]>();
  if (marked.length === 0) return null;
  const engine = await panelEngineId();
  const here = marked.filter((one) => isMarkedLocal(one, engine));
  const node = here.find((one) => one.state !== "revoked") ?? here[0];
  if (!node?.local) return null;
  const { proxyPort, servicePorts, memoryMaxMb, hosts } = node.local;
  return {
    id: node._id.toString(),
    live: node.state !== "revoked",
    name: node.name,
    networkId: node.network?.toString() ?? "",
    proxyPort,
    servicePorts: [servicePorts[0], servicePorts[1]],
    memoryMaxMb,
    hosts: [...hosts],
  };
}

/** The name the panel's router passes on to that node's proxy, and the port the proxy has. */
export interface LocalNodeRoute {
  networkId: string;
  name: string;
  port: number;
  proxyProtocol: boolean;
}

/** That route, while the node is there and not revoked; null without the node or without a name for it. */
export async function localNodeRoute(): Promise<LocalNodeRoute | null> {
  const node = await localNode();
  if (!node?.live || !node.networkId) return null;
  const network = await NetworkModel.findById(node.networkId).select("localRoute").lean<Pick<INetwork, "localRoute">>();
  const route = network?.localRoute;
  return route?.name
    ? { networkId: node.networkId, name: route.name, port: node.proxyPort, proxyProtocol: route.proxyProtocol === true }
    : null;
}
