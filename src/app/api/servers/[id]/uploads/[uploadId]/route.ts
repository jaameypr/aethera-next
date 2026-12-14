import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { declaredSize, pieceError, pieceOffset, readPiece } from "@/lib/api/upload-pieces";
import { getServer } from "@/lib/services/server.service";
import { assertServerPermission } from "@/lib/services/server-access";
import {
  acceptPiece,
  cancelUpload,
  checkPiece,
  parsePurpose,
  uploadState,
} from "@/lib/services/server-uploads.service";

// One upload of a server's file in pieces: PUT a piece at X-Upload-Offset,
// GET how much has arrived, DELETE it. The user's permission on the server is
// checked on every request, before anything else of it is read; a piece's
// headers and id, and for the first piece of a world whether the server can
// take one, are checked before its body is.

type Params = { id: string; uploadId: string };

async function serverFor(params: Params, userId: string) {
  const server = await getServer(params.id);
  if (!server) throw notFound("Server not found");
  await assertServerPermission(server, userId, "server.files");
  return server;
}

export const PUT = withAuth<Params>(async (req: NextRequest, { session, params }) => {
  try {
    const server = await serverFor(params, session.userId);
    const offset = pieceOffset(req);
    const size = declaredSize(req);
    const purpose = parsePurpose(req.headers.get("x-upload-purpose"));
    await checkPiece(server, params.uploadId, purpose, size, offset);
    const data = await readPiece(req);
    const after = await acceptPiece(server, session.userId, params.uploadId, offset, size, purpose, data);
    return Response.json({ size: after });
  } catch (error) {
    return pieceError(error);
  }
});

export const GET = withAuth<Params>(async (_req: NextRequest, { session, params }) => {
  try {
    const server = await serverFor(params, session.userId);
    return Response.json(await uploadState(String(server._id), session.userId, params.uploadId));
  } catch (error) {
    return errorResponse(error);
  }
});

export const DELETE = withAuth<Params>(async (_req: NextRequest, { session, params }) => {
  try {
    const server = await serverFor(params, session.userId);
    await cancelUpload(String(server._id), session.userId, params.uploadId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
});
