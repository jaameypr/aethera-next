import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, forbidden, notFound } from "@/lib/api/errors";
import {
  getProject,
  renameProject,
  deleteProject,
  logAction,
} from "@/lib/services/project.service";
import { assertProjectAdmin } from "@/lib/services/project-access";

function hasAccess(
  project: { owner: { toString(): string }; members: { userId: { toString(): string } }[] },
  userId: string,
): boolean {
  return (
    project.owner.toString() === userId ||
    project.members.some((m) => m.userId.toString() === userId)
  );
}

export const GET = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    // A project the caller is not in is not told apart from none.
    const project = await getProject(params.key);
    if (!project || !hasAccess(project, session.userId)) throw notFound("Project not found");

    return Response.json(project);
  } catch (error) {
    return errorResponse(error);
  }
});

/** For the project's owner and its admins, as renameProjectAction. */
export const PATCH = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    await assertProjectAdmin(params.key, session.userId);

    const { name } = await req.json();
    const updated = await renameProject(params.key, name);
    await logAction(params.key, "PROJECT_UPDATED", session.userId, { field: "name", value: updated.name });
    return Response.json(updated);
  } catch (error) {
    return errorResponse(error);
  }
});

export const DELETE = withAuth(
  async (req: NextRequest, { session, params }) => {
    try {
      // A project the caller is not in is not told apart from none; its members learn it is the owner's.
      const project = await getProject(params.key);
      if (!project || !hasAccess(project, session.userId)) throw notFound("Project not found");
      if (project.owner.toString() !== session.userId) throw forbidden();

      const { confirmationName } = await req.json();
      await deleteProject(params.key, confirmationName);
      return new Response(null, { status: 204 });
    } catch (error) {
      return errorResponse(error);
    }
  },
);
