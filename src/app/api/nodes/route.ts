import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { addNode, isNodeName, listNodes, localHostRow, type CloudnetKind } from "@/lib/nodes/node.service";
import {
  cloudnetInstallCommand,
  cloudnetSetup,
  cloudnetUpdateCommand,
  installCommand,
  isProxyPort,
  nodeSetup,
  updateCommand,
} from "@/lib/nodes/setup";
import { listFreeNetworks, listWaitingNetworks } from "@/lib/networks/network.service";
import { PROXY_PORT_DEFAULT } from "@/host/protocol/cloudnet";

export const dynamic = "force-dynamic";

/**
 * GET /api/nodes — the panel's own machine, the nodes, whether nodes can be
 * added (servers nodes, and CloudNet nodes), the networks a new CloudNet
 * node may join, and those CloudNet nodes wait in for their install (by
 * node name: one added again keeps its network).
 */
export const GET = withPermission("nodes.manage", async () => {
  const [local, nodes, networks, waitingNetworks] = await Promise.all([
    localHostRow(),
    listNodes(),
    listFreeNetworks(),
    listWaitingNetworks(),
  ]);
  const setup = nodeSetup();
  const cloudnet = cloudnetSetup();
  return Response.json({
    local,
    nodes,
    setup: setup.ready ? { ready: true } : { ready: false, reason: setup.reason },
    cloudnetSetup: cloudnet.ready ? { ready: true } : { ready: false, reason: cloudnet.reason },
    networks,
    waitingNetworks,
    updateCommand: updateCommand(),
    cloudnetUpdateCommand: cloudnetUpdateCommand(),
  });
});

const NAME_RULE =
  "A node name has 1 to 40 lower-case letters, digits and dashes, and does not start or end with a dash";

/**
 * POST /api/nodes — adds a node by name and answers with its install
 * command. The command carries a token that is shown this once.
 *
 * `{ name }` adds a servers node, as before. `{ name, role: "cloudnet",
 * network: {id} | {name, key}, proxyPort? }` adds a CloudNet node in a free
 * network, or in a new one; its proxy's port is 25565 unless it says another
 * (1024–65535, none of CloudNet's own or WireGuard's).
 */
export const POST = withPermission("nodes.manage", async (req, { session }) => {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const name = body?.name;
  if (!isNodeName(name)) return Response.json({ error: NAME_RULE }, { status: 400 });
  const role = body?.role ?? "servers";
  if (role !== "servers" && role !== "cloudnet") return Response.json({ error: "Not a role" }, { status: 400 });

  if (role === "servers") {
    if (body?.network !== undefined || body?.proxyPort !== undefined) {
      return Response.json({ error: "A servers node has no network and no proxy port" }, { status: 400 });
    }
    const setup = nodeSetup();
    if (!setup.ready) {
      return Response.json({ error: "Nodes cannot be added yet", reason: setup.reason }, { status: 409 });
    }
    const added = await addNode(name, session.userId);
    return created(added, installCommand(setup.panelUrl, added.token));
  }

  const proxyPort = body?.proxyPort ?? PROXY_PORT_DEFAULT;
  if (!isProxyPort(proxyPort)) {
    return Response.json(
      { error: "The proxy's port is one from 1024 to 65535, and none of 1410, 2812 and 51820" },
      { status: 400 },
    );
  }
  const network = body?.network;
  if (!network || typeof network !== "object" || Array.isArray(network)) {
    return Response.json({ error: "A CloudNet node needs a network" }, { status: 400 });
  }
  const setup = cloudnetSetup();
  if (!setup.ready) {
    return Response.json({ error: "CloudNet nodes cannot be added yet", reason: setup.reason }, { status: 409 });
  }
  try {
    const added = await addNode(name, session.userId, {
      role: "cloudnet",
      network: network as CloudnetKind["network"],
    });
    return created(added, cloudnetInstallCommand(setup.panelUrl, added.token, proxyPort));
  } catch (error) {
    return errorResponse(error);
  }
});

function created(
  added: Awaited<ReturnType<typeof addNode>>,
  command: string,
): Response {
  return Response.json(
    {
      nodeId: added.nodeId,
      nodeName: added.nodeName,
      role: added.role,
      networkId: added.networkId,
      expiresAt: added.expiresAt.toISOString(),
      command,
    },
    { status: 201, headers: { "Cache-Control": "no-store" } },
  );
}
