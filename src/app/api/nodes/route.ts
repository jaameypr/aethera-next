import { withPermission } from "@/lib/auth/guards";
import { addNode, isNodeName, listNodes, localHostRow } from "@/lib/nodes/node.service";
import { cloudnetUpdateCommand, installCommand, nodeSetup, updateCommand } from "@/lib/nodes/setup";

export const dynamic = "force-dynamic";

/**
 * GET /api/nodes — the panel's own machine, the nodes, and whether servers
 * nodes can be added. CloudNet nodes are listed with their network; they are
 * added from their network's Nodes tab (#57).
 */
export const GET = withPermission("nodes.manage", async () => {
  const [local, nodes] = await Promise.all([localHostRow(), listNodes()]);
  const setup = nodeSetup();
  return Response.json({
    local,
    nodes,
    setup: setup.ready ? { ready: true } : { ready: false, reason: setup.reason },
    updateCommand: updateCommand(),
    cloudnetUpdateCommand: cloudnetUpdateCommand(),
  });
});

const NAME_RULE =
  "A node name has 1 to 40 lower-case letters, digits and dashes, and does not start or end with a dash";

/**
 * POST /api/nodes `{ name }` — adds a servers node by name and answers with
 * its install command. The command carries a token that is shown this once.
 * A CloudNet node is refused here (400 ADD_FROM_NETWORK): it is added from
 * its network's Nodes tab, behind that network's permission (#57).
 */
export const POST = withPermission("nodes.manage", async (req, { session }) => {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const role = body?.role ?? "servers";
  if (role === "cloudnet") {
    return Response.json(
      { error: "CloudNet nodes are added from their network's Nodes tab", code: "ADD_FROM_NETWORK" },
      { status: 400 },
    );
  }
  if (role !== "servers") return Response.json({ error: "Not a role" }, { status: 400 });
  const name = body?.name;
  if (!isNodeName(name)) return Response.json({ error: NAME_RULE }, { status: 400 });
  if (body?.network !== undefined || body?.proxyPort !== undefined) {
    return Response.json({ error: "A servers node has no network and no proxy port" }, { status: 400 });
  }
  const setup = nodeSetup();
  if (!setup.ready) {
    return Response.json({ error: "Nodes cannot be added yet", reason: setup.reason }, { status: 409 });
  }
  const added = await addNode(name, session.userId);
  return Response.json(
    {
      nodeId: added.nodeId,
      nodeName: added.nodeName,
      role: added.role,
      networkId: added.networkId,
      expiresAt: added.expiresAt.toISOString(),
      command: installCommand(setup.panelUrl, added.token),
    },
    { status: 201, headers: { "Cache-Control": "no-store" } },
  );
});
