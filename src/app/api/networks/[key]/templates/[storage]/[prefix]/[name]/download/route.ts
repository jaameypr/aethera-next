import { errorResponse } from "@/lib/api/errors";
import { withNetwork } from "@/lib/networks/route";
import { checkTemplateDownload, downloadTemplate, templatePathOf, templatePlace } from "@/lib/networks/templates.service";

export const dynamic = "force-dynamic";

type Params = { key: string; storage: string; prefix: string; name: string };

/**
 * GET ?node= — the whole template as a zip, or with `path` one file of it.
 * Always a download: what a template holds is never shown as a page, and a
 * browser is told not to guess what it is. `check=1` says whether it may
 * start now, as a browser shows nothing of a refusal.
 */
export const GET = withNetwork<Params>("network.templates", async (req, { session, access, params }) => {
  try {
    const query = new URL(req.url).searchParams;
    const place = await templatePlace(access, query.get("node"), params);
    const asked = query.get("path");
    const path = asked === null ? null : templatePathOf(asked);
    if (query.get("check") === "1") {
      await checkTemplateDownload(place, session.userId, path);
      return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    }
    const { stream, size, filename } = await downloadTemplate(place, session.userId, path);
    return new Response(stream, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Cache-Control": "no-store",
        ...(size !== null ? { "Content-Length": String(size) } : {}),
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
});
