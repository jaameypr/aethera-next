import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import {
  listServers,
  createServer,
} from "@/lib/services/server.service";
import { assertProjectAdmin } from "@/lib/services/project-access";

export const GET = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    const servers = await listServers(params.key, session.userId);
    return Response.json(servers);
  } catch (error) {
    return errorResponse(error);
  }
});

export const POST = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    // Everyone else in the project gets a server by claiming a blueprint,
    // which limits its RAM and CPU.
    await assertProjectAdmin(params.key, session.userId);

    const body = await req.json();
    const server = await createServer(params.key, body, session.userId);
    return Response.json(server, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
});
