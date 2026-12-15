import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getProject } from "@/lib/services/project.service";
import { getProjectFeed } from "@/lib/services/activity.service";
import type { ProjectLogAction } from "@/lib/db/models/project-log";

export const GET = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    // A project the caller is not in is not told apart from none.
    const project = await getProject(params.key);
    const isOwner = project?.owner.toString() === session.userId;
    const isMember = !!project?.members.some((m) => m.userId.toString() === session.userId);
    if (!project || (!isOwner && !isMember)) throw notFound("Project not found");

    const url = new URL(req.url);
    const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
    const size = Math.min(100, Math.max(1, Number(url.searchParams.get("size")) || 25));
    const excludeParam = url.searchParams.get("exclude");
    const excludeActions = excludeParam
      ? (excludeParam.split(",") as ProjectLogAction[])
      : undefined;
    const sort = url.searchParams.get("sort") === "asc" ? "asc" : "desc";

    const result = await getProjectFeed(params.key, {
      page,
      size,
      excludeActions,
      sort,
    });
    return Response.json(result);
  } catch (error) {
    return errorResponse(error);
  }
});
