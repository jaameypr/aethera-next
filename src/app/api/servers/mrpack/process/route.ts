import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { badRequest, errorResponse } from "@/lib/api/errors";
import { panelStore } from "@/lib/hosts";
import { describeMrpackIndex } from "@/lib/services/pack-resolution.service";

/**
 * Finalizes an .mrpack chunked upload: reads the reassembled temp file,
 * parses modrinth.index.json, and returns pack metadata + uploadId.
 * The .mrpack file is kept in the panel's store until createServer hands it
 * to the new server.
 * Body: { uploadId: string, filename?: string }
 */
export const POST = withAuth(async (req: NextRequest, { session }) => {
  try {
    const body = await req.json() as { uploadId?: string; filename?: string };
    const { uploadId } = body;

    if (!uploadId || !/^[a-f0-9-]{36}$/i.test(uploadId)) {
      throw badRequest("Valid uploadId required");
    }

    const packs = panelStore().packs;
    // Only the pack's index is read, from the file on disk: the pack itself
    // is never held in memory.
    // A file that is no .mrpack says so (a plain message); anything else is
    // answered by the one rule for errors (see errorResponse).
    const index = await packs.stagedIndex(uploadId, session.userId);
    if (index === null) throw badRequest("Upload-Datei nicht gefunden. Bitte erneut hochladen.");

    const info = describeMrpackIndex(index);

    // Kept under its id so createServer can find it later
    await packs.keep(uploadId, session.userId).catch(() => {});

    return Response.json({ ok: true, uploadId, data: info });
  } catch (error) {
    console.error("[mrpack-process] Error:", error);
    const answer = errorResponse(error);
    return Response.json({ ok: false, ...(await answer.json()) }, { status: answer.status });
  }
});
