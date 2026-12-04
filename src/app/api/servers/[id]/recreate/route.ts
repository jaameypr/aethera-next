import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer, beginRecreateServer } from "@/lib/services/server.service";
import { assertServerPermission } from "@/lib/services/server-access";

/**
 * Hard restart: removes the server's container and builds a new one.
 *
 * Answers 409 VERSION_UPDATE_AVAILABLE when the server tracks the latest
 * Minecraft release and a newer one exists; repeat the request with
 * `versionAction: "update" | "keep"` to say what to do.
 */
export const POST = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.start");

    const body = (await req.json().catch(() => ({}))) as {
      versionAction?: "update" | "keep";
    };

    await beginRecreateServer(params.id, session.userId, {
      versionAction: body.versionAction,
    });
    return Response.json({ status: "stopping" }, { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
});
