import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { notFound } from "@/lib/api/errors";
import { pieceError } from "@/lib/api/upload-pieces";
import { getServer } from "@/lib/services/server.service";
import { assertServerPermission } from "@/lib/services/server-access";
import { finishUpload } from "@/lib/services/server-uploads.service";

// An upload that has arrived whole is handed to the server's host by a job:
// the answer names it (202), the browser follows it. A user with too many
// uploads open is told to wait (429), as for a piece.

type Params = { id: string; uploadId: string };

export const POST = withAuth<Params>(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.files");

    const body: unknown = await req.json().catch(() => null);
    const { jobId } = await finishUpload(
      server,
      session.userId,
      params.uploadId,
      typeof body === "object" && body !== null ? body : {},
    );
    return Response.json({ jobId }, { status: 202 });
  } catch (error) {
    return pieceError(error);
  }
});
