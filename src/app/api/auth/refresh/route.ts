import { NextRequest, NextResponse } from "next/server";
import { rotateRefreshToken } from "@/lib/auth/refresh-rotation";
import {
  buildAccessCookieOptions,
  buildAccessExpCookieOptions,
  buildRefreshCookieOptions,
} from "@/lib/auth/cookie-options";

const REJECTION_MESSAGES = {
  invalid: "Invalid refresh token",
  expired_or_revoked: "Refresh token expired or revoked",
  user_disabled: "User not found or disabled",
} as const;

export async function POST(req: NextRequest) {
  try {
    let token: string | undefined;
    try {
      const body = await req.json();
      token = body?.refreshToken;
    } catch {
      // No JSON body — fall through to cookie
    }

    token ??= req.cookies.get("refresh_token")?.value;
    if (!token) {
      return NextResponse.json(
        { error: "Refresh token required" },
        { status: 400 },
      );
    }

    const result = await rotateRefreshToken(token);
    if (!result.ok) {
      return NextResponse.json(
        { error: REJECTION_MESSAGES[result.reason] },
        { status: 401 },
      );
    }

    const response = NextResponse.json({
      accessToken: result.accessToken,
      accessExpiresAt: result.accessExpiresAt.toISOString(),
      refreshToken: result.refreshToken,
      refreshExpiresAt: result.refreshExpiresAt.toISOString(),
      persistent: result.persistent,
      userId: result.user.id,
      username: result.user.username,
      email: result.user.email,
      roles: result.user.roles,
    });

    response.cookies.set(
      "access_token",
      result.accessToken,
      buildAccessCookieOptions(),
    );
    response.cookies.set(
      "access_token_exp",
      result.accessExpiresAt.toISOString(),
      buildAccessExpCookieOptions(result.accessExpiresAt),
    );
    response.cookies.set(
      "refresh_token",
      result.refreshToken,
      buildRefreshCookieOptions({
        persist: result.persistent,
        refreshExpiresAt: result.refreshExpiresAt,
      }),
    );

    return response;
  } catch (error) {
    console.error("Refresh error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
