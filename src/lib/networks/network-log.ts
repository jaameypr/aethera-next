import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { networkLogKey } from "@/lib/constants/nodes";

/**
 * Writes an entry to a network's log (`_network:<id>`). A failed write
 * throws: a caller that logs before it acts (a console command) must not act
 * when its entry is not there.
 */
export async function logNetworkAction(
  networkId: string,
  action: ProjectLogAction,
  actorId: string,
  details: Record<string, unknown>,
): Promise<void> {
  await connectDB();
  await ProjectLogModel.create({ projectKey: networkLogKey(networkId), action, actor: actorId, details });
}
