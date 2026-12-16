import { localNode } from "@/lib/nodes/local-node";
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
import { LOCAL_PROXY_PORT_DEFAULT, LOCAL_SERVICE_PORTS_DEFAULT, localPortsProblem } from "@/host/rules/local-node";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

const NAME_RULE =
  "A node name has 1 to 40 lower-case letters, digits and dashes, and does not start or end with a dash";
const PORT_RULE = "The proxy's port is one from 1024 to 65535, and none of 1410, 2812 and 51820";
const [SERVICES_FROM, SERVICES_TO] = LOCAL_SERVICE_PORTS_DEFAULT;
const LOCAL_PORT_RULE = `The proxy's port is outside the services' ports on the panel's machine, ${SERVICES_FROM} to ${SERVICES_TO}`;

/**
 * GET /api/networks/<key>/nodes — the network's nodes (a narrow row), whether
 * the user may add and change them (the global nodes.manage), and whether
 * the panel can add CloudNet nodes now (without its address or runner pin).
 * Who may add them also sees whether the one place on the panel's own
 * machine is taken (#64), by whichever network's node.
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
      ...(canManage ? { localPlace: (await localNode())?.live ? "taken" : "free" } : {}),
      uninstall: canManage ? { keep: cloudnetUninstallCommand(), purge: cloudnetUninstallCommand({ purge: true }) } : null,
    },
    { headers: NO_STORE },
  );
});

/**
 * POST /api/networks/<key>/nodes `{ name, proxyPort?, local? }` — adds a
 * CloudNet node to this network and answers with its install command, shown
 * this once. A pending node of that name in this network gets a new command.
 * Needs network.view there and the global nodes.manage (Ruling 7).
 * `local: true` makes the command the one for the panel's own machine (#64)
 * and nothing else: the node is only marked as there once its runner proves
 * it, so one that runs the command elsewhere gets nothing by it.
 */
export const POST = withNetwork(
  "network.view",
  async (req, { session, access }) => {
    const body = await jsonObject(req);
    if (!body) return notAnObject();
    const name = body.name;
    if (!isNodeName(name)) return Response.json({ error: NAME_RULE }, { status: 400, headers: NO_STORE });
    const local = body.local ?? false;
    if (typeof local !== "boolean") {
      return Response.json({ error: "local is true or false" }, { status: 400, headers: NO_STORE });
    }
    const proxyPort = body.proxyPort ?? (local ? LOCAL_PROXY_PORT_DEFAULT : PROXY_PORT_DEFAULT);
    if (!isProxyPort(proxyPort)) return Response.json({ error: PORT_RULE }, { status: 400, headers: NO_STORE });
    if (local && localPortsProblem({ proxyPort, servicePorts: LOCAL_SERVICE_PORTS_DEFAULT })) {
      return Response.json({ error: LOCAL_PORT_RULE }, { status: 400, headers: NO_STORE });
    }
    const setup = cloudnetSetup();
    if (!setup.ready) {
      return Response.json(
        { error: "CloudNet nodes cannot be added yet", reason: setup.reason },
        { status: 409, headers: NO_STORE },
      );
    }
    if (local && (await localNode())?.live) {
      return Response.json(
        { error: "This panel has a CloudNet node on its machine already", code: "LOCAL_NODE_EXISTS" },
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
        command: cloudnetInstallCommand(setup.panelUrl, added.token, proxyPort, { forceLocal: local }),
      },
      { status: 201, headers: NO_STORE },
    );
  },
  { global: "nodes.manage" },
);
