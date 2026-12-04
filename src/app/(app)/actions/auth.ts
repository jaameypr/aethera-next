"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revokeRefreshToken } from "@/lib/auth/refresh-rotation";

export async function logoutAction() {
  const cookieStore = await cookies();
  const refreshToken = cookieStore.get("refresh_token")?.value;

  if (refreshToken) {
    try {
      await revokeRefreshToken(refreshToken);
    } catch {
      // The cookies are cleared below either way
    }
  }

  cookieStore.delete("access_token");
  cookieStore.delete("access_token_exp");
  cookieStore.delete("refresh_token");

  redirect("/login");
}
