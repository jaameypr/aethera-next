import { errorResponse } from "@/lib/api/errors";
import { declaredSize, pieceError, pieceOffset, readPiece } from "@/lib/api/upload-pieces";
import { withNetwork } from "@/lib/networks/route";
import {
  acceptTemplatePiece,
  cancelTemplateUpload,
  checkTemplatePiece,
  parseTemplatePurpose,
  templateUploadState,
} from "@/lib/networks/template-uploads.service";
import { templatePlace } from "@/lib/networks/templates.service";

export const dynamic = "force-dynamic";

// One upload for a template in pieces, as a server's are: PUT a piece at
// X-Upload-Offset, GET how much has arrived, DELETE it. A piece's headers and
// id are checked before its body is read.

type Params = { key: string; storage: string; prefix: string; name: string; uploadId: string };
const nodeOf = (req: Request) => new URL(req.url).searchParams.get("node");

export const PUT = withNetwork<Params>("network.templates", async (req, { session, access, params }) => {
  try {
    const place = await templatePlace(access, nodeOf(req), params);
    const offset = pieceOffset(req);
    const size = declaredSize(req);
    const purpose = parseTemplatePurpose(req.headers.get("x-upload-purpose"));
    checkTemplatePiece(params.uploadId, purpose, size);
    const data = await readPiece(req);
    const after = await acceptTemplatePiece(place, session.userId, params.uploadId, { offset, size, purpose, data });
    return Response.json({ size: after });
  } catch (error) {
    return pieceError(error);
  }
});

export const GET = withNetwork<Params>("network.templates", async (req, { session, access, params }) => {
  try {
    const place = await templatePlace(access, nodeOf(req), params);
    return Response.json(await templateUploadState(place, session.userId, params.uploadId), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});

export const DELETE = withNetwork<Params>("network.templates", async (req, { session, access, params }) => {
  try {
    const place = await templatePlace(access, nodeOf(req), params);
    await cancelTemplateUpload(place, session.userId, params.uploadId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
});
