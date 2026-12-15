import "server-only";

import { connectDB } from "@/lib/db/connection";
import { UserModel } from "@/lib/db/models/user";
import { objectIdOf } from "./ids";

/**
 * Whether the account is there and not disabled (#57). A session runs on for
 * a while after its account was disabled or deleted, and a deleted account
 * may still be named in a network: neither gives access to one.
 */
export async function accountIsOpen(userId: unknown): Promise<boolean> {
  const uid = objectIdOf(userId);
  if (!uid) return false;
  await connectDB();
  return !!(await UserModel.exists({ _id: uid, enabled: { $ne: false } }));
}
