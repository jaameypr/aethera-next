import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, forbidden, notFound } from "@/lib/api/errors";
import { getUserFile, deleteUserFile, openUserFile } from "@/lib/services/user-file.service";

export const GET = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    const doc = await getUserFile(params.id);
    if (!doc) throw notFound("File not found");
    if (doc.userId.toString() !== session.userId) throw forbidden();

    const webStream = await openUserFile(doc);

    return new Response(webStream, {
      headers: {
        "Content-Type": doc.mimeType,
        "Content-Disposition": `attachment; filename="${encodeURIComponent(doc.originalFilename)}"`,
        "Content-Length": String(doc.sizeBytes),
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
});

export const DELETE = withAuth(
  async (_req: NextRequest, { session, params }) => {
    try {
      const doc = await getUserFile(params.id);
      if (!doc) throw notFound("File not found");
      if (doc.userId.toString() !== session.userId) throw forbidden();

      await deleteUserFile(params.id);
      return new Response(null, { status: 204 });
    } catch (error) {
      return errorResponse(error);
    }
  },
);
