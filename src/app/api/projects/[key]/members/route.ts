import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { addMember, removeMember, logAction } from "@/lib/services/project.service";
import { assertMayAddMember, assertMayChangeMember } from "@/lib/services/project-access";

// The same rules as the project page's actions (actions/projects): the owner
// adds any role, an admin a manager or a viewer; each removes only members
// below them.

export const POST = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    const body = await req.json();
    const checked = await assertMayAddMember(params.key, session.userId, body?.userId, body?.role);
    const { userId, role } = checked;
    await addMember(params.key, userId, role, checked);
    await logAction(params.key, "MEMBER_ADDED", session.userId, { userId, role });
    return Response.json({ success: true }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
});

export const DELETE = withAuth(
  async (req: NextRequest, { session, params }) => {
    try {
      const body = await req.json();
      const checked = await assertMayChangeMember(params.key, session.userId, body?.userId);
      const { userId } = checked;
      await removeMember(params.key, userId, checked);
      await logAction(params.key, "MEMBER_REMOVED", session.userId, { userId });
      return new Response(null, { status: 204 });
    } catch (error) {
      return errorResponse(error);
    }
  },
);
