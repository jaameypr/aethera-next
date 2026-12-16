import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { listUserFiles } from "@/lib/services/user-file.service";

// A file comes in pieces: files/check, files/chunk, files/finish.

export const GET = withAuth(async (_req: NextRequest, { session }) => {
  try {
    const files = await listUserFiles(session.userId);
    return Response.json(files);
  } catch (error) {
    return errorResponse(error);
  }
});
