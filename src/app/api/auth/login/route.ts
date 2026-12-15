import { NextRequest, NextResponse } from "next/server";
import { connectDB } from "@/lib/db/connection";
import { UserModel } from "@/lib/db/models/user";
import { comparePassword } from "@/lib/auth/password";
import { setSessionCookies, startSession } from "@/lib/auth/sessions";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { usernameOrEmail, password, remember } = body;

    if (!usernameOrEmail || !password) {
      return NextResponse.json(
        { error: "Username/email and password are required" },
        { status: 400 },
      );
    }

    await connectDB();

    const identifier = usernameOrEmail.toLowerCase();
    const user = await UserModel.findOne({
      $or: [{ username: identifier }, { email: identifier }],
    });

    if (!user) {
      return NextResponse.json(
        { error: "Invalid credentials" },
        { status: 401 },
      );
    }

    const valid = await comparePassword(password, user.passwordHash);
    if (!valid) {
      return NextResponse.json(
        { error: "Invalid credentials" },
        { status: 401 },
      );
    }

    if (!user.enabled) {
      return NextResponse.json(
        { error: "Account is disabled" },
        { status: 403 },
      );
    }

    const tokens = await startSession(user, remember === true);

    const responseData = {
      accessToken: tokens.accessToken,
      accessExpiresAt: tokens.accessExpiresAt.toISOString(),
      refreshToken: tokens.refreshToken,
      refreshExpiresAt: tokens.refreshExpiresAt.toISOString(),
      userId: user._id.toString(),
      username: user.username,
      email: user.email,
      roles: user.roles,
    };

    const response = NextResponse.json(responseData);
    setSessionCookies(response.cookies, tokens);
    return response;
  } catch (error) {
    console.error("Login error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
