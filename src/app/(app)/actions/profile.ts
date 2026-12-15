"use server";

import { cookies } from "next/headers";
import { requireSession } from "@/lib/auth/guards";
import { goOnAfterNewPassword } from "@/lib/auth/sessions";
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
    const account = await changePassword(session.userId, data);
    const jar = await cookies();
    await goOnAfterNewPassword(account, jar, jar);
  } catch (err) {
    // The current one is wrong, or another was set meanwhile: the dialog says so in its user's words.
    const refusal = accessRefusalOf(err);
    if (refusal) return refusal;
    throw err;
  }
  return { success: true };
}
