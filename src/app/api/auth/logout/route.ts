import { NextRequest, NextResponse } from "next/server";
import { revokeRefreshToken } from "@/lib/auth/refresh-rotation";

export async function POST(req: NextRequest) {
  try {
    let token: string | undefined;

    try {
      const body = await req.json();
      token = body.refreshToken;
    } catch {
      // No body, try cookie
    }

    if (!token) {
      token = req.cookies.get("refresh_token")?.value;
    }

    if (token) {
      try {
        await revokeRefreshToken(token);
      } catch {
        // The cookies are cleared below either way
      }
    }

    const response = NextResponse.json({ success: true });
    response.cookies.delete("access_token");
    response.cookies.delete("access_token_exp");
    response.cookies.delete("refresh_token");

    return response;
  } catch (error) {
    console.error("Logout error:", error);
    return NextResponse.json({ success: true });
  }
}
