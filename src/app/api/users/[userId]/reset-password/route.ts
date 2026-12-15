import { NextRequest } from "next/server";
import { withPermission } from "@/lib/auth/guards";
import { resetPassword } from "@/lib/services/user.service";
import { errorResponse } from "@/lib/api/errors";
import { assertMayManageUser } from "@/lib/services/grant-limits";

export const POST = withPermission("admin.users", async (_req: NextRequest, { session, params }) => {
  try {
    await assertMayManageUser(session.userId, params.userId);
    const result = await resetPassword(params.userId);
    return Response.json({
      tempPassword: result.tempPassword,
      emailSent: result.emailSent,
    });
  } catch (error) {
    return errorResponse(error);
  }
});
