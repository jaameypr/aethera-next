import "server-only";

import { connectDB } from "@/lib/db/connection";
import { UserFileModel, type IUserFile } from "@/lib/db/models/user-file";
import { notFound } from "@/lib/api/errors";
import { localUploadPath, panelStore, uploadName } from "@/lib/hosts";
import { isHostError } from "@/host/errors";
import { assertPlainName } from "@/host/paths";

const EXPIRY_MS = 48 * 60 * 60 * 1000; // 48 hours

export async function uploadUserFile(
  file: File,
  identifier: string,
  userId: string,
): Promise<IUserFile> {
  await connectDB();

  // The file's name is whatever the sender says it is, and it becomes part of
  // a file name on disk.
  const name = `${identifier}-${assertPlainName(file.name)}`;
  await panelStore().uploads.save(name, new Uint8Array(await file.arrayBuffer()));
  const storagePath = localUploadPath(name);

  const expiresAt = new Date(Date.now() + EXPIRY_MS);

  const doc = await UserFileModel.create({
    identifier,
    originalFilename: file.name,
    storagePath,
    mimeType: file.type || "application/octet-stream",
    sizeBytes: file.size,
    userId,
    expiresAt,
  });

  return doc.toObject() as IUserFile;
}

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
