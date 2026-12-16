import { badRequest, errorResponse } from "@/lib/api/errors";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import {
  emptyFolder,
  listTemplateFiles,
  makeFolder,
  readTemplateFile,
  removeFile,
  templatePathOf,
  templatePlace,
  writeTemplateFile,
} from "@/lib/networks/templates.service";

export const dynamic = "force-dynamic";

// The files of one template on the node `node`. A path is a value here
// (`path`), never a part of the address: it is taken as it is, and checked
// in one place (templatePathOf).

type Params = { key: string; storage: string; prefix: string; name: string };
const NO_STORE = { "Cache-Control": "no-store" };

/** GET ?node= — all files and folders; with `path`, the text of one file with its version. */
export const GET = withNetwork<Params>("network.templates", async (req, { access, params }) => {
  try {
    const query = new URL(req.url).searchParams;
    const place = await templatePlace(access, query.get("node"), params);
    const path = query.get("path");
    const found = path === null ? await listTemplateFiles(place) : await readTemplateFile(place, templatePathOf(path));
    return Response.json(found, { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
});

/** PUT ?node= `{ path, content, seen? }` — writes a text file; 409 FILE_CHANGED where it is not the one that was seen. */
export const PUT = withNetwork<Params>("network.templates", async (req, { session, access, params }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    const place = await templatePlace(access, new URL(req.url).searchParams.get("node"), params);
    return Response.json(await writeTemplateFile(place, session.userId, templatePathOf(body.path), body.content, body.seen));
  } catch (error) {
    return errorResponse(error);
  }
});

/** POST ?node= `{ folder }` — an empty folder. */
export const POST = withNetwork<Params>("network.templates", async (req, { session, access, params }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    const place = await templatePlace(access, new URL(req.url).searchParams.get("node"), params);
    await makeFolder(place, session.userId, templatePathOf(body.folder));
    return Response.json({ ok: true }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
});

/** DELETE ?node=&path=&kind=file|folder — one file, or every file in a folder (CloudNet keeps the empty folder). */
export const DELETE = withNetwork<Params>("network.templates", async (req, { session, access, params }) => {
  try {
    const query = new URL(req.url).searchParams;
    const place = await templatePlace(access, query.get("node"), params);
    const path = templatePathOf(query.get("path"));
    const kind = query.get("kind");
    if (kind === "folder") return Response.json(await emptyFolder(place, session.userId, path));
    if (kind !== "file") throw badRequest("kind must be file or folder");
    await removeFile(place, session.userId, path);
    return Response.json({ files: 1 });
  } catch (error) {
    return errorResponse(error);
  }
});
