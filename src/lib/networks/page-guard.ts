import "server-only";

import { notFound, redirect } from "next/navigation";
import { requireSession, type Session } from "@/lib/auth/guards";
import { accountIsOpen } from "./account";
import { resolveNetworkAccess, type NetworkAccess } from "./network-access";
import type { NetworkPermission } from "./permissions";

/**
 * The first call of every page under /networks/[key] (#57): the session, and
 * the user's access to the network. Who has no access gets the page that is
 * not there, as for a network that does not exist (Ruling 5); a member
 * without the page's permission is sent to /unauthorized. A session whose
 * user is gone or disabled goes to the login page.
 */
export async function requireNetworkPage(
  key: string,
  permission: NetworkPermission,
): Promise<{ session: Session; access: NetworkAccess }> {
  const session = await requireSession();
  if (!(await accountIsOpen(session.userId))) redirect("/login");
  const access = await resolveNetworkAccess(key, session.userId);
  if (!access) notFound();
  if (!access.permissions.has(permission)) redirect("/unauthorized");
  return { session, access };
}
