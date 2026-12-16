import "server-only";

import { connectDB } from "@/lib/db/connection";
import { UserFileModel, type IUserFile } from "@/lib/db/models/user-file";
import { notFound } from "@/lib/api/errors";
import { panelStore, uploadName } from "@/lib/hosts";
import { isHostError } from "@/host/errors";

export async function listUserFiles(userId: string): Promise<IUserFile[]> {
  await connectDB();
  return UserFileModel.find({ userId })
    .sort({ createdAt: -1 })
    .lean<IUserFile[]>();
}

export async function getUserFile(fileId: string): Promise<IUserFile | null> {
  await connectDB();
  return UserFileModel.findById(fileId).lean<IUserFile>();
}

/** The bytes of an upload. Only a file of the upload directory is read. */
export async function openUserFile(
  file: Pick<IUserFile, "storagePath">,
): Promise<ReadableStream<Uint8Array>> {
  try {
    return await panelStore().uploads.open(uploadName(file));
  } catch (err) {
    if (isHostError(err) && err.code === "NOT_FOUND") throw notFound("File not found");
    throw err;
  }
}

export async function deleteUserFile(fileId: string): Promise<void> {
  await connectDB();
  const doc = await UserFileModel.findById(fileId);
  if (!doc) return;

  try {
    await panelStore().uploads.remove(uploadName(doc));
  } catch {
    // The file may already be gone (TTL expired or manually removed), or the
    // record names no file of the upload directory: then only the record goes.
  }

  await UserFileModel.findByIdAndDelete(fileId);
}
