import { badRequest, errorResponse } from "@/lib/api/errors";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import { servicePathOf, servicePlace } from "@/lib/networks/service-disk";
import {
  listServiceFolder,
  makeServiceFolder,
  moveServiceFile,
  readServiceFile,
  removeServiceFile,
  writeServiceFile,
} from "@/lib/networks/service-files.service";

export const dynamic = "force-dynamic";

// The files of one static service. A path is a value here (`path`,
// `folder`), never a part of the address: it is taken as it is, and checked
// in one place (servicePathOf), and by the node again.

type Params = { key: string; name: string };
const NO_STORE = { "Cache-Control": "no-store" };

/** GET ?folder= — what one folder holds ("" is the service's own); with `path`, the text of one file with its version. */
export const GET = withNetwork<Params>("network.files", async (req, { access, params }) => {
  try {
    const query = new URL(req.url).searchParams;
    const place = await servicePlace(access, params.name);
    const path = query.get("path");
    const found =
      path === null
        ? await listServiceFolder(place, servicePathOf(query.get("folder") ?? "", { folderItself: true }))
        : await readServiceFile(place, servicePathOf(path));
    return Response.json(found, { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
});

/** PUT `{ path, content, seen? }` — saves a text; 409 FILE_CHANGED where the file is not the one that was seen. */
export const PUT = withNetwork<Params>("network.files", async (req, { session, access, params }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    const place = await servicePlace(access, params.name);
    return Response.json(await writeServiceFile(place, session.userId, servicePathOf(body.path), body.content, body.seen));
  } catch (error) {
    return errorResponse(error);
  }
});

/** POST `{ folder }` — a new folder; `{ from, to }` — a file or folder moved or given another name. */
export const POST = withNetwork<Params>("network.files", async (req, { session, access, params }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    const place = await servicePlace(access, params.name);
    if (body.folder !== undefined) {
      await makeServiceFolder(place, session.userId, servicePathOf(body.folder));
      return Response.json({ ok: true }, { status: 201 });
    }
    if (body.from === undefined || body.to === undefined) throw badRequest("folder, or from and to, must be named");
    await moveServiceFile(place, session.userId, servicePathOf(body.from), servicePathOf(body.to));
    return Response.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
});

/** DELETE ?path= — a file, a link, or a folder with all it holds. */
export const DELETE = withNetwork<Params>("network.files", async (req, { session, access, params }) => {
  try {
    const path = servicePathOf(new URL(req.url).searchParams.get("path"));
    await removeServiceFile(await servicePlace(access, params.name), session.userId, path);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
});
