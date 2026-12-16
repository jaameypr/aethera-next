import type { NextRequest } from "next/server";
import { HttpError } from "@/lib/api/errors";

/** What Next passes on of a request body: more is cut off, whatever its headers say. */
export const BODY_PASSED_ON_BYTES = 10 * 1024 * 1024;

/** 413: the form came in one request, and Next passes on only its first 10 MB (BODY_PASSED_ON_BYTES). */
export const REQUEST_TOO_LARGE = "REQUEST_TOO_LARGE";

/**
 * The multipart form of a request. A body larger than Next passes on is cut
 * off without a word and would break the form (or, one day, be taken for a
 * whole file): it is refused for what it is, by what the sender says of its
 * length and by the form not being whole. A larger file goes in pieces
 * (upload-chunked), as the pages send them.
 */
export async function uploadForm(req: NextRequest): Promise<FormData> {
  const declared = Number(req.headers.get("content-length"));
  const text = `A request over ${BODY_PASSED_ON_BYTES / 1024 / 1024} MB cannot carry a file in one piece: send it in pieces`;
  if (Number.isFinite(declared) && declared > BODY_PASSED_ON_BYTES) {
    throw new HttpError(413, text, REQUEST_TOO_LARGE);
  }
  try {
    return await req.formData();
  } catch {
    throw new HttpError(413, `${text}, or the form did not arrive whole`, REQUEST_TOO_LARGE);
  }
}
