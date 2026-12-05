import "server-only";

import { randomUUID } from "node:crypto";
import { connectDB } from "@/lib/db/connection";
import { UserFileModel, type IUserFile } from "@/lib/db/models/user-file";
import { conflict, notFound } from "@/lib/api/errors";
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

  // The file is stored under a name the server makes: two users who send a
  // file of the same name never get the same file. The sender's name is kept
  // in the record only (it is what a download is called).
  assertPlainName(file.name);
  const name = `upload-${randomUUID()}`;
  await panelStore().uploads.save(name, new Uint8Array(await file.arrayBuffer()));
  const storagePath = localUploadPath(name);

  const expiresAt = new Date(Date.now() + EXPIRY_MS);

  let doc;
  try {
    doc = await UserFileModel.create({
      identifier,
      originalFilename: file.name,
      storagePath,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size,
      userId,
      expiresAt,
    });
  } catch (err) {
    // No record, no file.
    await panelStore().uploads.remove(name).catch(() => {});
    if ((err as { code?: number }).code === 11000) {
      throw conflict(`The identifier "${identifier}" is already used by another upload`);
    }
    throw err;
  }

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
