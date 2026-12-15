import { errorResponse } from "@/lib/api/errors";
import { declaredSize, pieceError, pieceOffset, readPiece } from "@/lib/api/upload-pieces";
import { withNetwork } from "@/lib/networks/route";
import { servicePlace } from "@/lib/networks/service-disk";
import {
  acceptServicePiece,
  cancelServiceUpload,
  checkServicePiece,
  parseServicePurpose,
  serviceUploadState,
} from "@/lib/networks/service-uploads.service";

export const dynamic = "force-dynamic";

// One upload for a static service in pieces, as a server's are: PUT a piece
// at X-Upload-Offset, GET how much has arrived, DELETE it. A piece's headers
// and id are checked before its body is read.

type Params = { key: string; name: string; uploadId: string };

export const PUT = withNetwork<Params>("network.files", async (req, { session, access, params }) => {
  try {
    const place = await servicePlace(access, params.name);
    const offset = pieceOffset(req);
    const size = declaredSize(req);
    parseServicePurpose(req.headers.get("x-upload-purpose"));
    checkServicePiece(params.uploadId, size);
    const data = await readPiece(req);
    return Response.json({ size: await acceptServicePiece(place, session.userId, params.uploadId, { offset, size, data }) });
  } catch (error) {
    return pieceError(error);
  }
});

export const GET = withNetwork<Params>("network.files", async (_req, { session, access, params }) => {
  try {
    const place = await servicePlace(access, params.name);
    return Response.json(await serviceUploadState(place, session.userId, params.uploadId), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});

export const DELETE = withNetwork<Params>("network.files", async (_req, { session, access, params }) => {
  try {
    await cancelServiceUpload(await servicePlace(access, params.name), session.userId, params.uploadId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
});
