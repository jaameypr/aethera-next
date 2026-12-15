import "server-only";

import type { NextRequest } from "next/server";
import { errorResponse } from "@/lib/api/errors";
import type { Session } from "@/lib/auth/guards";
import type { NetworkAccess } from "./network-access";
import type { NetworkPermission } from "./permissions";
import { withNetwork } from "./route";
import { serviceNameOf } from "./service-names";

/**
 * withNetwork for the routes of one service (#59), under
 * /api/networks/[key]/services/[name]: the name comes in its checked form
 * (404 SERVICE_GONE for anything else), nothing is cached, and a refusal has
 * its code, and its `reason` where one code has several.
 */
export function withService(
  permission: NetworkPermission,
  handler: (req: NextRequest, ctx: { session: Session; access: NetworkAccess; name: string }) => Promise<Response>,
) {
  return withNetwork<{ key: string; name: string }>(permission, async (req, { session, access, params }) => {
    let response: Response;
    try {
      const name = serviceNameOf(params.name);
      response = name
        ? await handler(req, { session, access, name })
        : Response.json({ error: "Service not found", code: "SERVICE_GONE" }, { status: 404 });
    } catch (error) {
      response = errorResponse(error);
      const reason = (error as { reason?: unknown } | null)?.reason;
      if (typeof reason === "string") {
        response = Response.json({ ...((await response.json()) as object), reason }, { status: response.status });
      }
    }
    // A stream has its own.
    if (!response.headers.has("Cache-Control")) response.headers.set("Cache-Control", "no-store");
    return response;
  });
}
