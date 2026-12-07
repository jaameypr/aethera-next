import { withPermission } from "@/lib/auth/guards";
import { addNode, isNodeName, listNodes, localHostRow } from "@/lib/nodes/node.service";
import { installCommand, nodeSetup, updateCommand } from "@/lib/nodes/setup";

export const dynamic = "force-dynamic";

/** GET /api/nodes — the panel's own machine, the nodes, and whether nodes can be added. */
export const GET = withPermission("nodes.manage", async () => {
  const [local, nodes] = await Promise.all([localHostRow(), listNodes()]);
  const setup = nodeSetup();
  return Response.json({
    local,
    nodes,
    setup: setup.ready ? { ready: true } : { ready: false, reason: setup.reason },
    updateCommand: updateCommand(),
  });
});

/**
 * POST /api/nodes — adds a node by name and answers with its install
 * command. The command carries a token that is shown this once.
 */
export const POST = withPermission("nodes.manage", async (req, { session }) => {
  const body = (await req.json().catch(() => null)) as { name?: unknown } | null;
  const name = body?.name;
  if (!isNodeName(name)) {
    return Response.json(
      { error: "A node name has 1 to 40 lower-case letters, digits and dashes, and does not start or end with a dash" },
      { status: 400 },
    );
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
      expiresAt: added.expiresAt.toISOString(),
      command: installCommand(setup.panelUrl, added.token),
    },
    { status: 201, headers: { "Cache-Control": "no-store" } },
  );
});
