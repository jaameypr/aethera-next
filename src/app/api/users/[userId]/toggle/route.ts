import { NextRequest } from "next/server";
import { withPermission } from "@/lib/auth/guards";
import { getUserById, setEnabled } from "@/lib/services/user.service";
import { errorResponse } from "@/lib/api/errors";
import { assertMayManageUser } from "@/lib/services/grant-limits";
import { changingAccounts } from "@/lib/services/access-turns";

export const POST = withPermission("admin.users", async (req: NextRequest, { session, params }) => {
  try {
    const body = await req.json();
    const { enabled } = body;

    if (typeof enabled !== "boolean") {
      return Response.json(
        { error: "enabled field required" },
        { status: 400 },
      );
    }

    const user = await getUserById(params.userId);
    if (!user) {
      return Response.json({ error: "User not found" }, { status: 404 });
    }

    await changingAccounts(async () =>
      setEnabled(params.userId, enabled, await assertMayManageUser(session.userId, params.userId, "toggle")),
    );
    return Response.json({ success: true, enabled });
  } catch (error) {
    return errorResponse(error);
  }
});
