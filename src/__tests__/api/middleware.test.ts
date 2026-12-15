import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { SignJWT } from "jose";
import { middleware } from "@/middleware";
import { signAccessToken, signRefreshToken } from "@/lib/auth/jwt";

const REFRESHED = {
  accessToken: "new-access",
  accessExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  refreshToken: "new-refresh",
  refreshExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  persistent: true,
};

function request(url: string, headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    headers: { cookie: "refresh_token=old-refresh", ...headers },
  });
}

function refreshCookie(res: Response): string | undefined {
  return res.headers.getSetCookie().find((c) => c.startsWith("refresh_token="));
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  fetchMock = vi.fn(async () => Response.json(REFRESHED));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the panel's header on the API's answers (#134)", () => {
  it("is on an answer of the API, whether it passes, is refused or is public, and not on a page", async () => {
    const api = await middleware(request("http://localhost:3000/api/jobs/x", { cookie: "" }));
    expect(api.status).toBe(401);
    expect(api.headers.get("x-aethera-panel")).toBe("1");

    const open = await middleware(request("http://localhost:3000/api/auth/login", { cookie: "" }));
    expect(open.headers.get("x-aethera-panel")).toBe("1");

    const page = await middleware(request("http://localhost:3000/login", { cookie: "" }));
    expect(page.headers.get("x-aethera-panel")).toBeNull();
  });
});

describe("middleware token refresh", () => {
  it("refreshes over plain http on its own port, although the proxy in front speaks https", async () => {
    // Next builds request.url from the listening host and port, and takes the
    // scheme from X-Forwarded-Proto: behind Caddy or Cloudflare it reads https.
    const res = await middleware(request("https://0.0.0.0:3000/dashboard"));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:3000/api/auth/refresh");
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.getSetCookie().join("\n")).toContain("access_token=new-access");
  });

  it("keeps the listening hostname when it is a real one", async () => {
    await middleware(request("https://localhost:3917/dashboard"));

    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:3917/api/auth/refresh");
  });

  it("keeps a remembered session persistent", async () => {
    const res = await middleware(request("http://localhost:3000/dashboard"));

    expect(refreshCookie(res)).toMatch(/Max-Age=\d+/i);
  });

  it("keeps a session-only login session-only", async () => {
    fetchMock.mockResolvedValue(Response.json({ ...REFRESHED, persistent: false }));

    const res = await middleware(request("http://localhost:3000/dashboard"));

    expect(refreshCookie(res)).toBeDefined();
    expect(refreshCookie(res)).not.toMatch(/Max-Age/i);
  });
});

describe("middleware access-token check", () => {
  const noSession = () =>
    fetchMock.mockResolvedValue(Response.json({ error: "no" }, { status: 401 }));

  function withAccessCookie(token: string, url = "http://localhost:3000/dashboard") {
    return new NextRequest(url, { headers: { cookie: `access_token=${token}` } });
  }

  it("lets a valid access token through without refreshing", async () => {
    const { token } = await signAccessToken("user-1", ["admin"]);

    const res = await middleware(withAccessCookie(token));

    expect(res.headers.get("location")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not accept a refresh token in place of an access token", async () => {
    // Both are signed with the same key. Pages and API routes check the type;
    // the middleware did not, and waved the request through to a page that
    // then refused it.
    noSession();
    const { token } = await signRefreshToken("user-1", "jti-1");

    const res = await middleware(withAccessCookie(token));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
  });

  it("does not accept a token issued for something else", async () => {
    noSession();
    const foreign = await new SignJWT({ roles: [], type: "access" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuer("some-other-app")
      .setExpirationTime("15m")
      .sign(new TextEncoder().encode(process.env.JWT_SECRET));

    const res = await middleware(withAccessCookie(foreign));

    expect(res.status).toBe(307);
  });
});

describe("middleware on the login page", () => {
  const LOGIN = "http://localhost:3000/login";

  it("sends a remembered user straight to the dashboard, signed in again", async () => {
    // The access token lasts minutes, the remembered login days: opening the
    // login page the next morning used to ask for the password again.
    const res = await middleware(request(LOGIN));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost:3000/dashboard");
    expect(res.headers.getSetCookie().join("\n")).toContain("access_token=new-access");
    expect(refreshCookie(res)).toContain("refresh_token=new-refresh");
  });

  it("shows the login page when the remembered login is no longer good", async () => {
    fetchMock.mockResolvedValue(Response.json({ error: "revoked" }, { status: 401 }));

    const res = await middleware(request(LOGIN));

    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("shows the login page to a visitor, without asking the refresh endpoint", async () => {
    const res = await middleware(new NextRequest(LOGIN));

    expect(res.headers.get("location")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves a signed-in user to the page, which knows whether the account still exists", async () => {
    const { token } = await signAccessToken("user-1", ["admin"]);

    const res = await middleware(
      new NextRequest(LOGIN, {
        headers: { cookie: `access_token=${token}; refresh_token=old-refresh` },
      }),
    );

    expect(res.headers.get("location")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("middleware without a usable session", () => {
  beforeEach(() => {
    fetchMock.mockResolvedValue(
      Response.json({ error: "Refresh token expired or revoked" }, { status: 401 }),
    );
  });

  it("sends a page navigation to the login page", async () => {
    const res = await middleware(request("http://localhost:3000/dashboard"));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(
      "http://localhost:3000/login?from=%2Fdashboard",
    );
  });

  it("answers a background API call with 401, not with the login page", async () => {
    const res = await middleware(
      request("http://localhost:3000/api/servers/abc/status", { accept: "*/*" }),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
  });

  it("answers an event stream with 401 as well", async () => {
    const res = await middleware(
      request("http://localhost:3000/api/servers/abc/logs/stream", {
        accept: "text/event-stream",
      }),
    );

    expect(res.status).toBe(401);
  });

  it("still redirects when the browser opens an API link as a page", async () => {
    const res = await middleware(
      request("http://localhost:3000/api/modules/discord/launch", {
        accept: "text/html,application/xhtml+xml",
        "sec-fetch-dest": "document",
      }),
    );

    expect(res.status).toBe(307);
  });
});
