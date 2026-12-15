import { AccessRefusalError } from "@/lib/api/errors";

// What an access check read is what its write changes: the check gives the
// version of the record it read, and the write goes through only while the
// record is still that one. For users and roles, whose services count every
// write (COUNTED): a date alone would not tell two changes of one millisecond
// apart.

/** A user's or a role's record as it was read (nulls: it carries none). */
export interface RecordVersion {
  updatedAt: Date | null;
  __v: number | null;
}

export function versionOf(record: { updatedAt?: Date | null; __v?: number | null }): RecordVersion {
  return { updatedAt: record.updatedAt ?? null, __v: record.__v ?? null };
}

/** The filter of a write to `id`: with `expected`, only while the record is still that one. */
export function stillAs(id: string, expected?: RecordVersion): Record<string, unknown> {
  return expected ? { _id: id, updatedAt: expected.updatedAt, __v: expected.__v } : { _id: id };
}

/** Part of every write to a user or a role: the next version. */
export const COUNTED = { $inc: { __v: 1 } };

/** After a write given `expected` that found nothing: 409 when the record is there, changed; else nothing (not found). */
export async function assertNotChanged(
  expected: RecordVersion | undefined,
  exists: () => PromiseLike<unknown>,
): Promise<void> {
  if (expected && (await exists())) {
    throw new AccessRefusalError(409, "This was changed in the meantime: reload and try again", "CHANGED_MEANWHILE");
  }
}
