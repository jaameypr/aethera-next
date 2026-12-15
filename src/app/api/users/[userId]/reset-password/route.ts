import { NextRequest, NextResponse } from "next/server";
import { withPermission } from "@/lib/auth/guards";
import { goOnAfterNewPassword } from "@/lib/auth/sessions";
import { resetPassword } from "@/lib/services/user.service";
import { errorResponse } from "@/lib/api/errors";
import { assertMayManageUser } from "@/lib/services/grant-limits";

export const POST = withPermission("admin.users", async (req: NextRequest, { session, params }) => {
  try {
    const { account, tempPassword, emailSent } = await resetPassword(
      params.userId,
      () => assertMayManageUser(session.userId, params.userId, "reset"),
      session.userId,
    );
    const response = NextResponse.json({ tempPassword, emailSent });
    // Their own: they go on, or the page with the new password would be gone before it was read.
    if (String(account._id) === session.userId) await goOnAfterNewPassword(account, req.cookies, response.cookies);
    return response;
  } catch (error) {
    return errorResponse(error);
  }
});
