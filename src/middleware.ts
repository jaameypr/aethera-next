import { NextResponse, type NextRequest } from "next/server";
import { verifyAccessToken } from "@/lib/auth/jwt";
import { PANEL_ANSWER_HEADER, PANEL_ANSWER_VALUE } from "@/lib/api/panel-answer";
import {
  buildAccessCookieOptions,
  buildAccessExpCookieOptions,
  buildRefreshCookieOptions,
} from "@/lib/auth/cookie-options";
import { CROSS_ORIGIN, CROSS_ORIGIN_TEXT, isForeignWrite } from "@/lib/auth/same-origin";

const PUBLIC_PATHS = [
  "/",
  "/login",
  "/register",
  "/setup",
  "/unauthorized",
];

function isPublicPath(pathname: string): boolean {
  if (PUBLIC_PATHS.includes(pathname)) return true;
  if (pathname.startsWith("/public/")) return true;
  if (pathname.startsWith("/api/auth/")) return true;
  if (pathname.startsWith("/api/setup")) return true;
  if (pathname.startsWith("/api/modules/") && pathname.endsWith("/health")) return true;
  if (pathname === "/api/backups/callback") return true;
  if (pathname.startsWith("/api/discord/internal/")) return true;
  if (pathname.startsWith("/api/discord/callback/")) return true;
  // A runner has no cookie: every runner route checks its session itself
  // (lib/nodes/gateway). The install script holds no secret.
  if (pathname.startsWith("/api/runner/")) return true;
  if (pathname === "/api/nodes/install.sh") return true;
  if (pathname.startsWith("/_next/")) return true;
  if (pathname === "/favicon.ico") return true;
  return false;
}

/**
 * The same check pages and API routes make (issuer and token type included).
 * If the middleware accepted more than they do, a request would be let
 * through here only to be refused, without a chance to refresh, there.
 */
async function verifyToken(token: string): Promise<boolean> {
  try {
    await verifyAccessToken(token);
    return true;
  } catch {
    return false;
  }
}

/**
 * The address this server process itself listens on, for calling its own API.
 *
 * Next builds `request.url` from the listening host and port but takes the
 * scheme from X-Forwarded-Proto. Behind a TLS-terminating proxy (Caddy,
 * Cloudflare) that reads `https://0.0.0.0:3000`, and a fetch to it dies in the
 * TLS handshake, because the listener speaks plain HTTP.
 */
function internalOrigin(requestUrl: string): string {
  const url = new URL(requestUrl);
  url.protocol = "http:";
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  else if (url.hostname === "[::]") url.hostname = "[::1]";
  return url.origin;
}

/** True when the browser is loading a document, not calling an API. */
function isPageNavigation(request: NextRequest): boolean {
  if (request.headers.get("sec-fetch-dest") === "document") return true;
  return (request.headers.get("accept") ?? "").includes("text/html");
}

interface RefreshedTokens {
  accessToken: string;
  accessExpiresAt?: string;
  refreshToken: string;
  refreshExpiresAt?: string;
  persistent?: boolean;
}

/** Exchanges the refresh token for new tokens, or returns null if that is not possible. */
async function refreshTokens(
  request: NextRequest,
  refreshToken: string,
): Promise<RefreshedTokens | null> {
  try {
    const response = await fetch(`${internalOrigin(request.url)}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
    });
    return response.ok ? ((await response.json()) as RefreshedTokens) : null;
  } catch (error) {
    console.error("[middleware] Token refresh request failed:", error);
    return null;
  }
}

function setTokenCookies(response: NextResponse, data: RefreshedTokens): void {
  response.cookies.set("access_token", data.accessToken, buildAccessCookieOptions());
  if (data.accessExpiresAt) {
    response.cookies.set(
      "access_token_exp",
      data.accessExpiresAt,
      buildAccessExpCookieOptions(new Date(data.accessExpiresAt)),
    );
  }
  // Same lifetime the refresh endpoint would have given the cookie itself: a
  // remembered login must not shrink to a session cookie here.
  response.cookies.set(
    "refresh_token",
    data.refreshToken,
    buildRefreshCookieOptions({
      persist: data.persistent !== false,
      refreshExpiresAt: data.refreshExpiresAt ? new Date(data.refreshExpiresAt) : undefined,
    }),
  );
}

/** Anyone can cause a refusal, as often as they like: the log says one an hour. */
const REFUSAL_LOG_MS = 60 * 60_000;
let refusalLoggedAt = -Infinity;

function refuseForeignWrite(request: NextRequest): NextResponse {
  const now = Date.now();
  if (now - refusalLoggedAt >= REFUSAL_LOG_MS) {
    refusalLoggedAt = now;
    const said = (name: string) => JSON.stringify(request.headers.get(name)?.slice(0, 80) ?? null);
    console.warn(
      `[middleware] Refused a write from another site's page: Sec-Fetch-Site ${said("sec-fetch-site")}, ` +
        `Origin ${said("origin")}, X-Forwarded-Host ${said("x-forwarded-host")}, Host ${said("host")}. ` +
        "More of them are not logged for an hour.",
    );
  }
  return NextResponse.json({ error: CROSS_ORIGIN_TEXT, code: CROSS_ORIGIN }, { status: 403 });
}

/** Every answer of the API says that it is the panel's own (see PANEL_ANSWER_HEADER). */
export async function middleware(request: NextRequest) {
  const response = await handle(request);
  if (request.nextUrl.pathname.startsWith("/api/")) response.headers.set(PANEL_ANSWER_HEADER, PANEL_ANSWER_VALUE);
  return response;
}

async function handle(request: NextRequest): Promise<NextResponse> {
  // Before anything else, and whether or not there is a session: the login
  // and the first setup take none, and another site must not sign the user in
  // as somebody else or set the panel up. For pages too, not only /api/: a
  // server action is posted to its page, and Next takes Origin "null" there
  // for a missing one and runs the action.
  if (isForeignWrite(request.method, request.headers)) return refuseForeignWrite(request);

  const { pathname } = request.nextUrl;

  const accessToken = request.cookies.get("access_token")?.value;
  const refreshToken = request.cookies.get("refresh_token")?.value;

  if (pathname === "/login") {
    // Someone whose login is remembered does not need the form: sign them in
    // again and move on. With a valid access token the page decides itself;
    // unlike this code it can ask the database whether the account still
    // exists (redirecting here regardless would loop with the pages that
    // send a deleted account to the login page).
    const hasAccess = !!accessToken && (await verifyToken(accessToken));
    if (!hasAccess && refreshToken) {
      const data = await refreshTokens(request, refreshToken);
      if (data) {
        const response = NextResponse.redirect(new URL("/dashboard", request.url));
        setTokenCookies(response, data);
        return response;
      }
    }
    return NextResponse.next();
  }

  if (isPublicPath(pathname)) {
    return NextResponse.next();
  }

  // Valid access token → continue
  if (accessToken && (await verifyToken(accessToken))) {
    return NextResponse.next();
  }

  // Expired access token but valid refresh token → call refresh endpoint
  if (refreshToken) {
    const data = await refreshTokens(request, refreshToken);
    if (data) {
      // Forward the new access token into the request so that server
      // components (e.g. requireSession in the layout) read the fresh
      // token in the same render cycle, not the expired one.
      const existingCookies = request.headers.get("cookie") ?? "";
      const filtered = existingCookies
        .split("; ")
        .filter((c) => !c.startsWith("access_token="))
        .join("; ");
      const updatedCookies = filtered
        ? `${filtered}; access_token=${data.accessToken}`
        : `access_token=${data.accessToken}`;
      const requestHeaders = new Headers(request.headers);
      requestHeaders.set("cookie", updatedCookies);

      const response = NextResponse.next({ request: { headers: requestHeaders } });
      setTokenCookies(response, data);
      return response;
    }
  }

  // No valid tokens. A script calling the API needs a status it can act on
  // (the client refreshes and retries on 401); a redirect would hand it the
  // login page's HTML instead.
  if (pathname.startsWith("/api/") && !isPageNavigation(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const loginUrl = new URL("/login", request.url);
  loginUrl.searchParams.set("from", pathname);
  return NextResponse.redirect(loginUrl);
}

// What is left out here is not checked for another site's page either, so no
// route that takes the session cookie may be (middleware-coverage.test).
// Runner routes are left out entirely: they authenticate themselves, and a
// body through the middleware is cut at 10 MB without a word (spike "tunnel").
// The install script is left out by its exact path, nothing below or beside it.
export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon\\.ico$|public/|api/runner/|api/nodes/install\\.sh$).*)",
  ],
};
