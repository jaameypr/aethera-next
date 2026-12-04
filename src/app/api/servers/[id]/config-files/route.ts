import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { assertServerPermission } from "@/lib/services/server-access";
import {
  listConfigFiles,
  readConfigFile,
  writeConfigFile,
} from "@/lib/services/config-files.service";

/**
 * The configuration files of the server's mods and plugins, or with `?path=`
 * the text of one of them.
 */
export const GET = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.settings");

    const filePath = req.nextUrl.searchParams.get("path");
    return Response.json(
      filePath === null
        ? await listConfigFiles(params.id)
        : await readConfigFile(params.id, filePath),
    );
  } catch (error) {
    return errorResponse(error);
  }
});

/** Writes `content` into the configuration file at `path`. */
export const PUT = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.settings");

    const body = (await req.json().catch(() => null)) as {
      path?: unknown;
      content?: unknown;
    } | null;
    return Response.json(await writeConfigFile(params.id, body?.path, body?.content));
  } catch (error) {
    return errorResponse(error);
  }
});
