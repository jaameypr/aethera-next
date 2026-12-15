import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { verifyAccessToken, type AccessTokenPayload } from "./jwt";
import { accountIsOpen, endWithAccount } from "./account";
import { hasPermission } from "../permissions";
import { heldPermissions } from "../services/permission-check";
import { unauthorized, forbidden, HttpError, errorResponse } from "../api/errors";
import { canonicalParams } from "../api/object-id";
import { streamOf } from "../api/sse";
import { maintenanceResponse } from "../services/maintenance";
import type { NextRequest } from "next/server";

export interface Session {
  userId: string;
  roles: string[];
  /** When the login this came with ends, in ms since 1970: a stream that should end with it waits until then. */
  expiresAt?: number;
}

// A token runs on after its account was disabled or deleted, or got a new
// password. So every guard asks for the account as well (see ./account), and
// nothing else in the panel reads the token: a new route or page gets its
// session from one of these.

/** A session as its token tells it: with the number its account had when it was started. */
interface TokenSession extends Session {
  epoch: number;
}

const sessionIn = (payload: AccessTokenPayload): TokenSession => ({
  userId: payload.sub,
  roles: payload.roles,
  epoch: payload.epoch ?? 0,
  ...(payload.exp === undefined ? {} : { expiresAt: payload.exp * 1000 }),
});

/** Whose token the request carries. Says nothing of the account: for the guards here only. */
async function getSession(): Promise<TokenSession | null> {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get("access_token")?.value;
  if (!accessToken) return null;

  try {
    return sessionIn(await verifyAccessToken(accessToken));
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
    return (await accountIsOpen(session.userId, session.epoch)) ? session : null;
  } catch {
    // Database trouble must not take the login page down with it.
    return null;
  }
}

/** The session of a page or a server action; without one, or with its account closed, the login page. */
export async function requireSession(): Promise<Session> {
  const session = await getSession();
  if (!session || !(await accountIsOpen(session.userId, session.epoch))) {
    redirect("/login");
  }
  return session;
}

export async function requirePermission(permissionName: string): Promise<Session> {
  const session = await getSession();
  // None: no such account, a disabled one, or a session that is over.
  const held = session && (await heldPermissions(session.userId, session.epoch));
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
 * while the panel is in maintenance. A stream stays open only for as long as
 * its request would be let in again, with the same login.
 */
function guarded<P extends RouteParams>(
  admit: (session: TokenSession) => Promise<void>,
  handler: Handler<P>,
  options: RouteOptions,
) {
  return async (req: NextRequest, segmentData: { params: Promise<P> }) => {
    const accessToken = req.cookies.get("access_token")?.value;
    if (!accessToken) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    let session: TokenSession;
    try {
      session = sessionIn(await verifyAccessToken(accessToken));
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
      const stream = streamOf(response);
      if (stream) {
        endWithAccount(session.userId, stream.channel, async () => {
          try {
            await admit(session);
          } catch (error) {
            if (error instanceof HttpError) return false;
            throw error;
          }
          return stream.allowed ? stream.allowed() : true;
        }, session.expiresAt);
      }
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
      if (!(await accountIsOpen(session.userId, session.epoch))) throw unauthorized();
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
      // None: no such account, a disabled one, or a session that is over (not told apart).
      const held = await heldPermissions(session.userId, session.epoch);
      if (!held) throw unauthorized("User not found");

      if (!hasPermission(held.userPermissions, held.rolePermissions, permission)) {
        throw forbidden("Insufficient permissions");
      }
    },
    handler,
    options,
  );
}
