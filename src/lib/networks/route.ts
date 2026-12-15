import "server-only";

import type { NextRequest } from "next/server";
import { withAuth, type RouteOptions, type Session } from "@/lib/auth/guards";
import { checkPermission } from "@/lib/services/permission-check";
import { maintenanceResponse } from "@/lib/services/maintenance";
import { accountIsOpen } from "./account";
import { resolveNetworkAccess, type NetworkAccess } from "./network-access";
import type { NetworkPermission } from "./permissions";

/** A network route's options: maintenance as withAuth's, and a global permission it needs as well. */
export type NetworkRouteOptions = RouteOptions & {
  /** A global permission (checkPermission) the user needs besides the network permission, e.g. nodes.manage. */
  global?: string;
};

/** Requests that only read: let through while the panel is in maintenance. */
const READS = new Set(["GET", "HEAD", "OPTIONS"]);
const NO_STORE = { "Cache-Control": "no-store" };

/** What a route made by withNetwork asks for. */
export interface NetworkRoute {
  permission: NetworkPermission;
  global?: string;
  duringMaintenance?: true;
}
const ROUTES = new WeakMap<object, NetworkRoute>();

/** What a route handler asks for, if withNetwork made it; else null. The scan of the routes (a test) reads it. */
export function networkRouteOf(handler: unknown): NetworkRoute | null {
  return typeof handler === "function" ? (ROUTES.get(handler) ?? null) : null;
}

/**
 * Wraps every route under /api/networks/[key] (#57). In this order:
 *
 * 1. a session of a user who still exists and is not disabled (else 401);
 * 2. the user's access to the network, from its owner and members only
 *    (none: 404, the same as for a network that is not there);
 * 3. the network permission (else 403);
 * 4. `options.global`, a global permission, through checkPermission (else 403);
 * 5. maintenance, for a request that changes something, unless
 *    `duringMaintenance`: who may not is told so first;
 * 6. the handler, with the access.
 *
 * A global admin does not skip step 2 or 3: they never look at global roles.
 */
export function withNetwork<P extends Record<string, string> & { key: string }>(
  permission: NetworkPermission,
  handler: (req: NextRequest, ctx: { session: Session; params: P; access: NetworkAccess }) => Promise<Response>,
  options: NetworkRouteOptions = {},
) {
  const route = withAuth<P>(
    async (req, { session, params }) => {
      if (!(await accountIsOpen(session.userId))) {
        return Response.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
      }
      const access = await resolveNetworkAccess(params.key, session.userId);
      if (!access) {
        return Response.json({ error: "Network not found", code: "NETWORK_NOT_FOUND" }, { status: 404, headers: NO_STORE });
      }
      if (!access.permissions.has(permission)) {
        return Response.json({ error: "Insufficient permissions", code: "NETWORK_FORBIDDEN" }, { status: 403, headers: NO_STORE });
      }
      if (options.global !== undefined && !(await checkPermission(session.userId, options.global))) {
        return Response.json({ error: "Insufficient permissions", code: "FORBIDDEN" }, { status: 403, headers: NO_STORE });
      }
      if (!options.duringMaintenance && !READS.has(req.method.toUpperCase())) {
        const refused = maintenanceResponse();
        if (refused) return refused;
      }
      return handler(req, { session, params, access });
    },
    { duringMaintenance: true },
  );
  ROUTES.set(route, {
    permission,
    ...(options.global !== undefined ? { global: options.global } : {}),
    ...(options.duringMaintenance ? { duringMaintenance: true as const } : {}),
  });
  return route;
}

/** A request body that is a JSON object; null for anything else (no JSON, an array, a value). */
export async function jsonObject(req: NextRequest): Promise<Record<string, unknown> | null> {
  const body: unknown = await req.json().catch(() => null);
  return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

/** 400 for a body that is not a JSON object. */
export function notAnObject(): Response {
  return Response.json({ error: "The request body is not a JSON object" }, { status: 400, headers: NO_STORE });
}
