import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { uploadForm } from "@/lib/api/upload-form";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import {
  readFile,
  writeFile,
  deleteFile,
  uploadFile,
  downloadFile,
  downloadFolderAsZip,
  checkDownload,
  moveFile,
} from "@/lib/services/file.service";
import { assertServerPermission } from "@/lib/services/server-access";

function extractFilepath(params: { path: string[] }): string {
  return params.path.join("/");
}

export const GET = withAuth<{ id: string; path: string[] }>(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.files");

    const filepath = extractFilepath(params);
    const url = new URL(req.url);

    // Whether a download may start now: the page asks before it starts one,
    // since the browser shows nothing of a refusal.
    if (url.searchParams.get("download") === "check") {
      await checkDownload(params.id, session.userId);
      return Response.json({ ok: true });
    }

    if (url.searchParams.get("download") === "true") {
      // Try file first, fall back to folder zip
      try {
        const { stream, filename, size } = await downloadFile(params.id, filepath, session.userId);
        return new Response(stream, {
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": `attachment; filename="${encodeURIComponent(filename)}"`,
            "Content-Length": String(size),
            // What the server's files hold is never taken for a page or a script.
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch {
        const { stream, filename } = await downloadFolderAsZip(params.id, filepath, session.userId);
        return new Response(stream, {
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="${encodeURIComponent(filename)}"`,
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
    }

    const result = await readFile(params.id, filepath);
    return Response.json(result);
  } catch (error) {
    return errorResponse(error);
  }
});

export const PUT = withAuth<{ id: string; path: string[] }>(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.files");

    const filepath = extractFilepath(params);
    const body = (await req.json().catch(() => null)) as { content?: unknown } | null;
    await writeFile(params.id, filepath, body?.content as string);
    return Response.json({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
});

export const DELETE = withAuth<{ id: string; path: string[] }>(
  async (_req: NextRequest, { session, params }) => {
    try {
      const server = await getServer(params.id);
      if (!server) throw notFound("Server not found");
      await assertServerPermission(server, session.userId, "server.files");

      const filepath = extractFilepath(params);
      await deleteFile(params.id, filepath);
      return new Response(null, { status: 204 });
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const POST = withAuth<{ id: string; path: string[] }>(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.files");

    const filepath = extractFilepath(params);
    const url = new URL(req.url);

    if (url.searchParams.get("action") === "move") {
      const { to } = await req.json();
      if (!to || typeof to !== "string") {
        return Response.json({ error: '"to" is required' }, { status: 400 });
      }
      await moveFile(params.id, filepath, to);
      return Response.json({ success: true });
    }

    const formData = await uploadForm(req);
    const file = formData.get("file") as File | null;
    if (!file) {
      return Response.json({ error: "file is required" }, { status: 400 });
    }

    await uploadFile(params.id, filepath, file, session.userId);
    return Response.json({ success: true }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
});
