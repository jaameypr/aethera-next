"use server";

import { requireSession } from "@/lib/auth/guards";
import { assertNotInMaintenance } from "@/lib/services/maintenance";
import { changePassword } from "@/lib/services/user.service";
import { accessRefusalOf } from "@/lib/api/errors";

export async function changePasswordAction(data: {
  currentPassword: string;
  newPassword: string;
}) {
  const session = await requireSession();
  assertNotInMaintenance();

  if (data.newPassword.length < 8) {
    throw new Error("New password must be at least 8 characters");
  }

  try {
    await changePassword(session.userId, data);
  } catch (err) {
    // Another password was set meanwhile: the dialog says so in its user's words.
    const refusal = accessRefusalOf(err);
    if (refusal) return refusal;
    throw err;
  }
  return { success: true };
}
