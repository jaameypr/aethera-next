import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { verifyAccessToken, type AccessTokenPayload } from "./jwt";
import { accountIsOpen, endWithAccount } from "./account";
import { hasPermission } from "../permissions";
import { heldPermissions } from "../services/permission-check";
import { unauthorized, forbidden, HttpError, errorResponse } from "../api/errors";
import { canonicalParams } from "../api/object-id";
import { channelOf } from "../api/sse";
import { maintenanceResponse } from "../services/maintenance";
import type { NextRequest } from "next/server";

export interface Session {
  userId: string;
  roles: string[];
}

// A token runs on after its account was disabled or deleted. So every guard
// asks for the account as well (see ./account), and nothing else in the panel
// reads the token: a new route or page gets its session from one of these.

/** Whose token the request carries. Says nothing of the account: for the guards here only. */
async function getSession(): Promise<Session | null> {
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
    return (await accountIsOpen(session.userId)) ? session : null;
  } catch {
    // Database trouble must not take the login page down with it.
    return null;
  }
}

/** The session of a page or a server action; without one, or with its account closed, the login page. */
export async function requireSession(): Promise<Session> {
  const session = await getSession();
  if (!session || !(await accountIsOpen(session.userId))) {
    redirect("/login");
  }
  return session;
}

export async function requirePermission(permissionName: string): Promise<Session> {
  const session = await getSession();
  // None: no such account, or a disabled one.
  const held = session && (await heldPermissions(session.userId));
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

type Handler<P> = (
  req: NextRequest,
  context: { session: Session; params: P },
) => Promise<Response>;

/**
 * A route for who has a session and passes `admit` (which throws the refusal
 * otherwise). Who may not do it is told so first; who may is told to wait
 * while the panel is in maintenance.
 */
function guarded<P extends RouteParams>(
  admit: (session: Session) => Promise<void>,
  handler: Handler<P>,
  options: RouteOptions,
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

    try {
      await admit(session);

      if (!options.duringMaintenance && !READS.has(req.method.toUpperCase())) {
        const refused = maintenanceResponse();
        if (refused) return refused;
      }

      // The ids among them in their one text: what the panel keeps by an id's text is not got around by another.
      const params = canonicalParams(await segmentData.params);
      const response = await handler(req, { session, params });
      const channel = channelOf(response);
      if (channel) endWithAccount(session.userId, channel);
      return response;
    } catch (error) {
      // An HttpError is an answer (401 unknown user, 403 missing permission…).
      // Letting it escape would make Next answer 500 instead. Anything else
      // is a fault and stays one.
      if (error instanceof HttpError) return errorResponse(error);
      throw error;
    }
  };
}

/** A route for everyone with a session whose account is still there and enabled. */
export function withAuth<P extends RouteParams = Record<string, string>>(
  handler: Handler<P>,
  options: RouteOptions = {},
) {
  return guarded<P>(
    async (session) => {
      if (!(await accountIsOpen(session.userId))) throw unauthorized();
    },
    handler,
    options,
  );
}

export function withPermission<P extends RouteParams = Record<string, string>>(
  permission: string,
  handler: Handler<P>,
  options: RouteOptions = {},
) {
  return guarded<P>(
    async (session) => {
      // None: no such account, or a disabled one (not told apart).
      const held = await heldPermissions(session.userId);
      if (!held) throw unauthorized("User not found");

      if (!hasPermission(held.userPermissions, held.rolePermissions, permission)) {
        throw forbidden("Insufficient permissions");
      }
    },
    handler,
    options,
  );
}
