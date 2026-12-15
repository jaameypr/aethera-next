"use server";

import { revalidatePath } from "next/cache";
import { requireSession } from "@/lib/auth/guards";
import { assertNotInMaintenance } from "@/lib/services/maintenance";
import {
  createProject,
  getProject,
  renameProject,
  deleteProject,
  addMember,
  removeMember,
  updateMemberRole,
  logAction,
  type ProjectMemberRole,
} from "@/lib/services/project.service";
import {
  assertMayAddMember,
  assertMayChangeMember,
  assertProjectAdmin,
} from "@/lib/services/project-access";
import { searchUsersToAdd } from "@/lib/services/user.service";
import { accessRefusalOf, publicErrorMessage } from "@/lib/api/errors";
import type { AccessRefusal } from "@/lib/access-refusals";

// Every action here is a public endpoint (its id is in the page's bundle): it
// decides on its own who may call it, whatever the page offers. The rules are
// the API routes' (project-access), so both ways in agree.

/** A refusal a page says in its user's words (see access-refusals), or the error as no more than publicErrorMessage lets out. */
function failure(err: unknown, fallback: string): AccessRefusal {
  const refusal = accessRefusalOf(err);
  if (refusal) return refusal;
  throw new Error(publicErrorMessage(err, fallback));
}

function revalidateProject(projectKey?: string) {
  revalidatePath("/projects");
  revalidatePath("/dashboard");
  if (projectKey) revalidatePath(`/projects/${projectKey}`);
}

/** For who holds `project.create`, up to the limit it names (see createProject). */
export async function createProjectAction(data: {
  key: string;
  name: string;
}): Promise<void | AccessRefusal> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const project = await createProject({ key: data.key, name: data.name, owner: session.userId });
    await logAction(project.key, "PROJECT_CREATED", session.userId, { name: project.name });
  } catch (err) {
    return failure(err, "Failed to create project");
  }

  revalidateProject(data.key);
}

/** For the project's owner and its admins. */
export async function renameProjectAction(data: {
  projectKey: string;
  name: string;
}): Promise<void> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    await assertProjectAdmin(data.projectKey, session.userId);
    const project = await renameProject(data.projectKey, data.name);
    await logAction(data.projectKey, "PROJECT_UPDATED", session.userId, {
      field: "name",
      value: project.name,
    });
  } catch (err) {
    throw new Error(publicErrorMessage(err, "Failed to rename project"));
  }

  revalidateProject(data.projectKey);
}

/** For the project's owner only. */
export async function deleteProjectAction(data: {
  projectKey: string;
  confirmationName: string;
}): Promise<void> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    if (typeof data.projectKey !== "string") throw new Error("Project not found");
    const project = await getProject(data.projectKey);
    if (!project) throw new Error("Project not found");
    if (project.owner.toString() !== session.userId) {
      throw new Error("Nur der Projektinhaber kann das Projekt löschen");
    }
    await deleteProject(data.projectKey, data.confirmationName);
  } catch (err) {
    throw new Error(publicErrorMessage(err, "Failed to delete project"));
  }

  revalidateProject(data.projectKey);
}

/** For the owner (any role) and the admins (manager or viewer): see assertMayAddMember. */
export async function addProjectMemberAction(data: {
  projectKey: string;
  userId: string;
  role: ProjectMemberRole;
}): Promise<void | AccessRefusal> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const checked = await assertMayAddMember(data.projectKey, session.userId, data.userId, data.role);
    const { userId, role } = checked;
    await addMember(data.projectKey, userId, role, checked);
    await logAction(data.projectKey, "MEMBER_ADDED", session.userId, { userId, role });
  } catch (err) {
    return failure(err, "Failed to add member");
  }

  revalidateProject(data.projectKey);
}

/** For the owner, and the admins for members below them: see assertMayChangeMember. */
export async function updateProjectMemberRoleAction(data: {
  projectKey: string;
  userId: string;
  role: ProjectMemberRole;
}): Promise<void | AccessRefusal> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    // A change names its role: none at all is refused as an unknown one, not read as a removal.
    const checked = await assertMayChangeMember(data.projectKey, session.userId, data.userId, data.role ?? null);
    const { userId, role } = checked;
    await updateMemberRole(data.projectKey, userId, role!, checked);
    await logAction(data.projectKey, "MEMBER_ROLE_CHANGED", session.userId, { userId, role });
  } catch (err) {
    return failure(err, "Failed to update member role");
  }

  revalidateProject(data.projectKey);
}

/** For the owner, and the admins for members below them: see assertMayChangeMember. */
export async function removeProjectMemberAction(data: {
  projectKey: string;
  userId: string;
}): Promise<void | AccessRefusal> {
  const session = await requireSession();
  assertNotInMaintenance();

  try {
    const checked = await assertMayChangeMember(data.projectKey, session.userId, data.userId);
    const { userId } = checked;
    await removeMember(data.projectKey, userId, checked);
    await logAction(data.projectKey, "MEMBER_REMOVED", session.userId, { userId });
  } catch (err) {
    return failure(err, "Failed to remove member");
  }

  revalidateProject(data.projectKey);
}

/** Accounts to add, by part of their name: for who may add someone, see searchUsersToAdd. */
export async function searchUsersAction(data: {
  q: string;
}): Promise<{ _id: string; username: string }[]> {
  const session = await requireSession();
  return searchUsersToAdd(session.userId, data?.q);
}
