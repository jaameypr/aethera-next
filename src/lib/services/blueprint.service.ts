import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import {
  BlueprintModel,
  type IBlueprint,
} from "@/lib/db/models/blueprint";
import { createServer, defaultServerImage, type ServerCreateInput } from "@/lib/services/server.service";
import { forbidden, notFound } from "@/lib/api/errors";
import { logAction } from "@/lib/services/project.service";
import { resolveProjectRole } from "@/lib/services/project-access";
import { placementFor } from "@/lib/nodes/node.service";

export type { IBlueprint };

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export async function listBlueprints(
  projectKey: string,
  userId: string,
): Promise<IBlueprint[]> {
  await connectDB();

  const role = await resolveProjectRole(projectKey, userId);
  if (!role) return [];

  return BlueprintModel.find({ projectKey, status: "available" })
    .sort({ createdAt: -1 })
    .lean<IBlueprint[]>();
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export async function createBlueprint(
  projectKey: string,
  data: { name: string; maxRam: number; maxCpus?: number; maxBackupStorageGb?: number; host?: string | null },
  actorId: string,
): Promise<IBlueprint> {
  await connectDB();

  const role = await resolveProjectRole(projectKey, actorId);
  if (role !== "owner" && role !== "admin") throw forbidden();
  // The host is the owner's or admin's to choose, among those open to the
  // project; it may be away now, the server is made later.
  const host = await placementFor(projectKey, data.host, { mustBeOnline: false });

  const blueprint = await BlueprintModel.create({
    projectKey,
    name: data.name.trim(),
    maxRam: data.maxRam,
    ...(data.maxCpus != null ? { maxCpus: data.maxCpus } : {}),
    ...(data.maxBackupStorageGb != null ? { maxBackupStorageGb: data.maxBackupStorageGb } : {}),
    ...(host ? { host } : {}),
    status: "available",
    createdBy: actorId,
  });

  await logAction(projectKey, "SERVER_CREATED", actorId, {
    event: "BLUEPRINT_CREATED",
    blueprintId: blueprint._id.toString(),
    name: data.name,
    maxRam: data.maxRam,
    maxCpus: data.maxCpus,
    maxBackupStorageGb: data.maxBackupStorageGb,
  });

  return blueprint.toObject() as IBlueprint;
}

export async function deleteBlueprint(
  blueprintId: string,
  actorId: string,
): Promise<void> {
  await connectDB();

  const blueprint = await BlueprintModel.findById(blueprintId);
  if (!blueprint) throw notFound("Blueprint not found");

  const role = await resolveProjectRole(blueprint.projectKey, actorId);
  if (role !== "owner" && role !== "admin") throw forbidden();

  await BlueprintModel.findByIdAndDelete(blueprintId);
}

export async function updateBlueprint(
  blueprintId: string,
  data: { name?: string; maxRam?: number; maxCpus?: number; maxBackupStorageGb?: number; host?: string | null },
  actorId: string,
): Promise<IBlueprint> {
  await connectDB();

  const blueprint = await BlueprintModel.findById(blueprintId);
  if (!blueprint) throw notFound("Blueprint not found");
  if (blueprint.status !== "available") {
    throw new Error("Nur verfügbare Blueprints können bearbeitet werden");
  }

  const role = await resolveProjectRole(blueprint.projectKey, actorId);
  if (role !== "owner" && role !== "admin") throw forbidden();

  const update: Record<string, unknown> = {};
  if (data.host !== undefined) {
    const host = await placementFor(blueprint.projectKey, data.host, { mustBeOnline: false });
    if (host) update.host = host;
    else update.$unset = { host: 1 };
  }
  if (data.name !== undefined) update.name = data.name.trim();
  if (data.maxRam !== undefined) update.maxRam = data.maxRam;
  if (data.maxCpus !== undefined) update.maxCpus = data.maxCpus;
  if (data.maxBackupStorageGb !== undefined) update.maxBackupStorageGb = data.maxBackupStorageGb;

  const updated = await BlueprintModel.findByIdAndUpdate(blueprintId, update, {
    returnDocument: "after",
  }).lean<IBlueprint>();

  return updated!;
}

/**
 * The blueprint, if the user may claim it: it is there, not claimed yet, and
 * the user is a member of its project who is no viewer (as initializeBlueprint
 * requires). Refused otherwise.
 */
export async function assertMayClaimBlueprint(blueprintId: string, userId: string): Promise<IBlueprint> {
  await connectDB();
  const blueprint = mongoose.isValidObjectId(blueprintId)
    ? await BlueprintModel.findById(blueprintId).lean<IBlueprint>()
    : null;
  if (!blueprint) throw notFound("Blueprint not found");
  if (blueprint.status === "claimed") throw new Error("Blueprint is already claimed");
  const role = await resolveProjectRole(blueprint.projectKey, userId);
  if (role === "viewer" || !role) throw forbidden();
  return blueprint;
}

export async function initializeBlueprint(
  blueprintId: string,
  serverData: ServerCreateInput,
  actorId: string,
): Promise<{ serverId: string; folderMovedAside?: string }> {
  await connectDB();

  const blueprint = await BlueprintModel.findById(blueprintId);
  if (!blueprint) throw notFound("Blueprint not found");
  if (blueprint.status === "claimed") {
    throw new Error("Blueprint is already claimed");
  }

  const role = await resolveProjectRole(blueprint.projectKey, actorId);
  if (role === "viewer" || !role) throw forbidden();

  if (serverData.memory > blueprint.maxRam) {
    throw new Error(
      `RAM exceeds blueprint limit: ${serverData.memory} MB requested, ${blueprint.maxRam} MB allowed`,
    );
  }

  if (blueprint.maxCpus != null && serverData.cpus != null && serverData.cpus > blueprint.maxCpus) {
    throw new Error(
      `CPU exceeds blueprint limit: ${serverData.cpus} cores requested, ${blueprint.maxCpus} cores allowed`,
    );
  }

  // Copy quota caps onto the server so they survive blueprint deletion
  // and can be re-enforced on subsequent updateServer calls. The host is
  // the blueprint's, whatever the claimer sent; createServer checks it is
  // still open to the project. A claimed server has its own port: being
  // reached by name is not offered on a claim.
  const claimed: ServerCreateInput = { ...serverData };
  delete claimed.host;
  delete claimed.route;
  const serverDataWithQuota: ServerCreateInput = {
    ...claimed,
    // A blueprint names no image: the claimer gets the configured default,
    // never one of their choosing.
    image: defaultServerImage(),
    ...(blueprint.host ? { host: blueprint.host } : {}),
    maxRamMb: blueprint.maxRam,
    ...(blueprint.maxCpus != null ? { maxCpus: blueprint.maxCpus } : {}),
    ...(blueprint.maxBackupStorageGb != null
      ? { maxBackupStorageGb: blueprint.maxBackupStorageGb }
      : {}),
  };

  const server = await createServer(blueprint.projectKey, serverDataWithQuota, actorId);
  const serverId = server._id.toString();

  await BlueprintModel.findByIdAndUpdate(blueprintId, {
    status: "claimed",
    serverId: server._id,
  });

  await logAction(blueprint.projectKey, "SERVER_CREATED", actorId, {
    event: "BLUEPRINT_INITIALIZED",
    blueprintId: blueprint._id.toString(),
    serverId,
  });

  return { serverId, ...(server.folderMovedAside ? { folderMovedAside: server.folderMovedAside } : {}) };
}
