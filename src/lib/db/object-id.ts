import mongoose from "mongoose";

/**
 * `id` as the one text an ObjectId has (24 lower-case hex digits), or null
 * when it is none. Ids are compared as text in the access checks: an
 * upper-case spelling of an id must not pass as another user's, while the
 * database reads it as the same one.
 */
export function canonicalObjectId(id: unknown): string | null {
  if (typeof id !== "string" || !mongoose.isObjectIdOrHexString(id)) return null;
  return new mongoose.Types.ObjectId(id).toHexString();
}
