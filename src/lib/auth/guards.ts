import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { verifyAccessToken, type AccessTokenPayload } from "./jwt";
import { connectDB } from "../db/connection";
import { UserModel } from "../db/models/user";
import { hasPermission } from "../permissions";
import { heldPermissions } from "../services/permission-check";
import { unauthorized, forbidden, HttpError, errorResponse } from "../api/errors";
import { canonicalParams } from "../api/object-id";
import { maintenanceResponse } from "../services/maintenance";
import type { NextRequest } from "next/server";

export interface Session {
  userId: string;
  roles: string[];
}

export async function getSession(): Promise<Session | null> {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get("access_token")?.value;
  if (!accessToken) return null;

  try {
    const payload: AccessTokenPayload = await verifyAccessToken(accessToken);
    return { userId: payload.sub, roles: payload.roles };
  } catch {
    return null;
  }
}

/**
 * The session, but only if its account still exists and is enabled.
 *
 * For deciding to send someone *away* from the login page: the app's pages
 * send a login without an account (or with a disabled one) *to* the login
 * page, so going by the token alone would bounce the browser between the two.
 */
export async function getConfirmedSession(): Promise<Session | null> {
  const session = await getSession();
  if (!session) return null;

  try {
    await connectDB();
    return (await UserModel.exists({ _id: session.userId, enabled: { $ne: false } })) ? session : null;
  } catch {
    // Database trouble must not take the login page down with it.
    return null;
  }
}

export async function requireSession(): Promise<Session> {
  const session = await getSession();
  if (!session) {
    redirect("/login");
  }
  return session;
}

export async function requirePermission(permissionName: string): Promise<Session> {
  const session = await requireSession();

  // None: no such account, or a disabled one.
  const held = await heldPermissions(session.userId);
  if (!held) redirect("/login");

  if (!hasPermission(held.userPermissions, held.rolePermissions, permissionName)) {
    redirect("/unauthorized");
  }

  return session;
}

// API route wrappers
type RouteParams = Record<string, string | string[]>;

export interface RouteOptions {
  /**
   * The route changes something but must work while the panel is in
   * maintenance (the move's own routes). Every other request that is not a
   * read is refused then (see services/maintenance).
   */
  duringMaintenance?: boolean;
}

/** Requests that only read: let through while the panel is in maintenance. */
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

export function withAuth<P extends RouteParams = Record<string, string>>(
  handler: (
    req: NextRequest,
    context: { session: Session; params: P },
  ) => Promise<Response>,
  options: RouteOptions = {},
) {
  return async (req: NextRequest, segmentData: { params: Promise<P> }) => {
    const accessToken = req.cookies.get("access_token")?.value;
    if (!accessToken) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    let session: Session;
    try {
      const payload = await verifyAccessToken(accessToken);
      session = { userId: payload.sub, roles: payload.roles };
    } catch {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (!options.duringMaintenance && !READS.has(req.method.toUpperCase())) {
      const refused = maintenanceResponse();
      if (refused) return refused;
    }

    // The ids among them in their one text: what the panel keeps by an id's text is not got around by another.
    const params = canonicalParams(await segmentData.params);
    try {
      return await handler(req, { session, params });
    } catch (error) {
      // An HttpError is an answer (401 unknown user, 403 missing permission…).
      // Letting it escape would make Next answer 500 instead. Anything else
      // is a fault and stays one.
      if (error instanceof HttpError) return errorResponse(error);
      throw error;
    }
  };
}

export function withPermission<P extends RouteParams = Record<string, string>>(
  permission: string,
  handler: (
    req: NextRequest,
    context: { session: Session; params: P },
  ) => Promise<Response>,
  options: RouteOptions = {},
) {
  return withAuth<P>(async (req, context) => {
    // None: no such account, or a disabled one (not told apart).
    const held = await heldPermissions(context.session.userId);
    if (!held) {
      throw unauthorized("User not found");
    }

    if (!hasPermission(held.userPermissions, held.rolePermissions, permission)) {
      throw forbidden("Insufficient permissions");
    }

    // Who may not do it is told so first; who may is told to wait.
    if (!options.duringMaintenance && !READS.has(req.method.toUpperCase())) {
      const refused = maintenanceResponse();
      if (refused) return refused;
    }

    return handler(req, context);
  }, { duringMaintenance: true });
}
