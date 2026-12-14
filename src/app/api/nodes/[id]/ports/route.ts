import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { closeNodePort, listNodePorts, openNodePort, OutcomeUnknown } from "@/lib/nodes/cloudnet.service";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** The answer for a failure: an unknown outcome carries the ports the node said when it was asked again. */
function failed(error: unknown): Response {
  if (error instanceof OutcomeUnknown) {
    return Response.json(
      { error: error.message, code: error.code, outcome: "unknown", ports: error.ports },
      { status: error.statusCode, headers: NO_STORE },
    );
  }
  return errorResponse(error);
}

/** GET /api/nodes/<id>/ports — the ports open on a CloudNet node: those the panel opened, and those that stay open. */
export const GET = withPermission<{ id: string }>("nodes.manage", async (req, { params }) => {
  try {
    return Response.json(await listNodePorts(params.id, req.signal), { headers: NO_STORE });
  } catch (error) {
    return failed(error);
  }
});

/** POST /api/nodes/<id>/ports `{ port, proto }` — opens a port on the node's firewall. Audited. */
export const POST = withPermission<{ id: string }>("nodes.manage", async (req, { params, session }) => {
  const body = await req.json().catch(() => null);
  try {
    return Response.json(await openNodePort(params.id, body, session.userId, req.signal), { headers: NO_STORE });
  } catch (error) {
    return failed(error);
  }
});

/** DELETE /api/nodes/<id>/ports `{ port, proto }` — closes a port the panel opened. Audited. */
export const DELETE = withPermission<{ id: string }>("nodes.manage", async (req, { params, session }) => {
  const body = await req.json().catch(() => null);
  try {
    return Response.json(await closeNodePort(params.id, body, session.userId, req.signal), { headers: NO_STORE });
  } catch (error) {
    return failed(error);
  }
});
