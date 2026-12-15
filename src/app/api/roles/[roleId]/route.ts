import { NextRequest } from "next/server";
import { withPermission } from "@/lib/auth/guards";
import {
  getRoleById,
  updateRole,
  deleteRole,
} from "@/lib/services/role.service";
import { errorResponse } from "@/lib/api/errors";
import { assertMayChangeRole } from "@/lib/services/grant-limits";
import { changingAccounts } from "@/lib/services/access-turns";

export const GET = withPermission("admin.roles", async (_req: NextRequest, { params }) => {
  try {
    const role = await getRoleById(params.roleId);
    if (!role) {
      return Response.json({ error: "Role not found" }, { status: 404 });
    }
    return Response.json(role);
  } catch (error) {
    return errorResponse(error);
  }
});

export const PATCH = withPermission("admin.roles", async (req: NextRequest, { session, params }) => {
  try {
    const body = (await req.json()) ?? {};
    const role = await changingAccounts(async () =>
      updateRole(params.roleId, body, await assertMayChangeRole(session.userId, params.roleId, body)),
    );
    if (!role) {
      return Response.json({ error: "Role not found" }, { status: 404 });
    }
    return Response.json(role);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("duplicate key")
    ) {
      return Response.json(
        { error: "Role name already taken" },
        { status: 409 },
      );
    }
    return errorResponse(error);
  }
});

export const DELETE = withPermission("admin.roles", async (_req: NextRequest, { session, params }) => {
  try {
    await changingAccounts(async () =>
      deleteRole(params.roleId, await assertMayChangeRole(session.userId, params.roleId, {}, true)),
    );
    return Response.json({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
});
