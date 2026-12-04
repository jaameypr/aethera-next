import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { assertServerPermission } from "@/lib/services/server-access";
import {
  readServerProperties,
  writeServerProperties,
} from "@/lib/services/server-properties.service";

/** The server's server.properties: every key, and what waits for a restart. */
export const GET = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.settings");

    return Response.json(await readServerProperties(params.id));
  } catch (error) {
    return errorResponse(error);
  }
});

/**
 * Sets the properties in the body (name → value); the others stay as they
 * are. Answers where the change went: into the file, or waiting for a restart.
 */
export const PUT = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.settings");

    const changes = await req.json().catch(() => null);
    return Response.json(await writeServerProperties(params.id, changes));
  } catch (error) {
    return errorResponse(error);
  }
});
