import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { searchUsersToAdd } from "@/lib/services/user.service";

/** Accounts to add, by part of their name: as searchUsersAction, for who may add someone. */
export const GET = withAuth(async (req: NextRequest, { session }) => {
  const q = req.nextUrl.searchParams.get("q") ?? "";
  return Response.json(await searchUsersToAdd(session.userId, q));
});
