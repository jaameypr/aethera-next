import { addNode, isNodeName } from "@/lib/nodes/node.service";
import {
  cloudnetInstallCommand,
  cloudnetSetup,
  cloudnetUninstallCommand,
  cloudnetUpdateCommand,
  isProxyPort,
} from "@/lib/nodes/setup";
import { checkPermission } from "@/lib/services/permission-check";
import { networkCloudnetView } from "@/lib/networks/cloudnet-update";
import { logNetworkAction } from "@/lib/networks/network-log";
import { listNodesOfNetwork, runnersOfNetwork } from "@/lib/networks/network-nodes";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import { PROXY_PORT_DEFAULT } from "@/host/protocol/cloudnet";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

const NAME_RULE =
  "A node name has 1 to 40 lower-case letters, digits and dashes, and does not start or end with a dash";
const PORT_RULE = "The proxy's port is one from 1024 to 65535, and none of 1410, 2812 and 51820";

/**
 * GET /api/networks/<key>/nodes — the network's nodes (a narrow row), whether
 * the user may add and change them (the global nodes.manage), and whether
 * the panel can add CloudNet nodes now (without its address or runner pin).
 * Who may change nodes also gets what takes one off its machine, and what
 * each runner needs (`runners`, by node id) with the command that updates one
 * by hand. `cloudnet` is the network's CloudNet version and its update.
 */
export const GET = withNetwork("network.view", async (_req, { session, access }) => {
  const [nodes, canManage] = await Promise.all([
    listNodesOfNetwork(access.id),
    checkPermission(session.userId, "nodes.manage"),
  ]);
  const setup = cloudnetSetup();
  const [cloudnet, runners] = await Promise.all([
    networkCloudnetView(access.id, canManage),
    canManage ? runnersOfNetwork(access.id) : null,
  ]);
  return Response.json(
    {
      nodes,
      canManage,
      cloudnet,
      runners,
      runnerUpdateCommand: canManage ? cloudnetUpdateCommand() : null,
      setup: setup.ready ? { ready: true } : { ready: false, reason: setup.reason },
      uninstall: canManage ? { keep: cloudnetUninstallCommand(), purge: cloudnetUninstallCommand({ purge: true }) } : null,
    },
    { headers: NO_STORE },
  );
});

/**
 * POST /api/networks/<key>/nodes `{ name, proxyPort? }` — adds a CloudNet
 * node to this network and answers with its install command, shown this
 * once. A pending node of that name in this network gets a new command.
 * Needs network.view there and the global nodes.manage (Ruling 7).
 */
export const POST = withNetwork(
  "network.view",
  async (req, { session, access }) => {
    const body = await jsonObject(req);
    if (!body) return notAnObject();
    const name = body.name;
    if (!isNodeName(name)) return Response.json({ error: NAME_RULE }, { status: 400, headers: NO_STORE });
    const proxyPort = body.proxyPort ?? PROXY_PORT_DEFAULT;
    if (!isProxyPort(proxyPort)) return Response.json({ error: PORT_RULE }, { status: 400, headers: NO_STORE });
    const setup = cloudnetSetup();
    if (!setup.ready) {
      return Response.json(
        { error: "CloudNet nodes cannot be added yet", reason: setup.reason },
        { status: 409, headers: NO_STORE },
      );
    }
    const added = await addNode(name, session.userId, { role: "cloudnet", network: { id: access.id } });
    await logNetworkAction(access.id, "NETWORK_NODE_ADDED", session.userId, {
      networkId: access.id,
      networkName: access.name,
      nodeId: added.nodeId,
      nodeName: added.nodeName,
    });
    return Response.json(
      {
        nodeId: added.nodeId,
        nodeName: added.nodeName,
        expiresAt: added.expiresAt.toISOString(),
        command: cloudnetInstallCommand(setup.panelUrl, added.token, proxyPort),
      },
      { status: 201, headers: NO_STORE },
    );
  },
  { global: "nodes.manage" },
);
