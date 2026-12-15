import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import {
  uploadUserFile,
  listUserFiles,
} from "@/lib/services/user-file.service";
import { BODY_PASSED_ON_BYTES, USER_FILE_MAX_BYTES } from "@/lib/utils/user-file-limit";

/**
 * A file too large for one request: the page words it in its user's language
 * from the code and the limit (verzeichnis.upload.tooLarge).
 */
function tooLarge(): Response {
  return Response.json(
    { error: `A file over ${USER_FILE_MAX_BYTES / 1024 / 1024} MB cannot be uploaded here`, code: "FILE_TOO_LARGE", limit: USER_FILE_MAX_BYTES },
    { status: 413 },
  );
}

export const GET = withAuth(async (_req: NextRequest, { session }) => {
  try {
    const files = await listUserFiles(session.userId);
    return Response.json(files);
  } catch (error) {
    return errorResponse(error);
  }
});

export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    // Next passes on only the first 10 MB of a body and ends the stream there:
    // what the browser says it sends is what tells a file that was cut off.
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > BODY_PASSED_ON_BYTES) return tooLarge();

    if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
      return Response.json({ error: "file and identifier are required" }, { status: 400 });
    }
    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      // Not a whole form: a body that was cut off (no length said).
      return tooLarge();
    }
    const file = formData.get("file") as File | null;
    if (file && file.size > USER_FILE_MAX_BYTES) return tooLarge();
    const identifier = (formData.get("identifier") as string | null)?.trim();

    if (!file || !identifier) {
      return Response.json(
        { error: "file and identifier are required" },
        { status: 400 },
      );
    }

    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(identifier)) {
      return Response.json(
        { error: "identifier must be lowercase alphanumeric with hyphens" },
        { status: 400 },
      );
    }

    const doc = await uploadUserFile(file, identifier, session.userId);
    return Response.json(doc, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
});
