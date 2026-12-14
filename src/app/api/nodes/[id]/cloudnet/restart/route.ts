import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { OutcomeUnknown, restartCloudnet } from "@/lib/nodes/cloudnet.service";

export const dynamic = "force-dynamic";

/** POST /api/nodes/<id>/cloudnet/restart — restarts CloudNet on a CloudNet node. Audited. */
export const POST = withPermission<{ id: string }>("nodes.manage", async (req, { params, session }) => {
  try {
    return Response.json(await restartCloudnet(params.id, session.userId, req.signal));
  } catch (error) {
    if (error instanceof OutcomeUnknown) {
      return Response.json(
        { error: error.message, code: error.code, outcome: "unknown" },
        { status: error.statusCode },
      );
    }
    return errorResponse(error);
  }
});
