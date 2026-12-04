import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ProjectModel } from "@/lib/db/models/project";
import { forbidden } from "@/lib/api/errors";

export type ProjectRole = "owner" | "admin" | "manager" | "viewer";

/** What a user is in a project, or null if they are not in it (or it does not exist). */
export async function resolveProjectRole(
  projectKey: string,
  userId: string,
): Promise<ProjectRole | null> {
  await connectDB();
  const project = await ProjectModel.findOne({ key: projectKey }).lean();
  if (!project) return null;

  if (project.owner.toString() === userId) return "owner";

  const member = project.members.find((m) => m.userId.toString() === userId);
  if (!member) return null;
  if (member.role === "admin") return "admin";
  if (member.role === "viewer") return "viewer";
  return "manager"; // "manager" and legacy "member" both treated as manager
}

/**
 * Passes for the project's owner and its admins: the ones who decide what
 * runs in the project and with how much RAM and CPU. Everyone else gets 403,
 * also for a project that does not exist.
 */
export async function assertProjectAdmin(projectKey: string, userId: string): Promise<void> {
  const role = await resolveProjectRole(projectKey, userId);
  if (role !== "owner" && role !== "admin") throw forbidden();
}
