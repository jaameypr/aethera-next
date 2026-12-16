import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { networkLogKey } from "@/lib/constants/nodes";

/**
 * Writes an entry to a network's log (`_network:<id>`) and answers its id. A
 * failed write throws: a caller that logs before it acts (a console command)
 * must not act when its entry is not there.
 */
export async function logNetworkAction(
  networkId: string,
  action: ProjectLogAction,
  actorId: string,
  details: Record<string, unknown>,
): Promise<string> {
  await connectDB();
  const entry = await ProjectLogModel.create({ projectKey: networkLogKey(networkId), action, actor: actorId, details });
  return entry._id.toString();
}

/**
 * A change to a network with its entry in the network's log, made so that no
 * change is ever without its entry: the entry is written first, and only then
 * is `apply` run. `apply` answers whether it changed the record; it answers
 * false when its conditional write found the record no longer as it was read
 * (nothing changed), and only then is the entry taken back. When the entry
 * cannot be written, nothing changes (it throws). When `apply` throws, the
 * change may or may not have happened, so the entry stays, marked
 * `result: "unknown"`: an entry too many is the safe side, a change without
 * one is not. `resultOf` is for a caller that can say more than that from
 * what was thrown.
 */
export async function changeWithEntry(
  networkId: string,
  action: ProjectLogAction,
  actorId: string,
  details: Record<string, unknown>,
  apply: () => Promise<boolean>,
  resultOf: (err: unknown) => string = () => "unknown",
): Promise<boolean> {
  const entryId = await logNetworkAction(networkId, action, actorId, details);
  let applied: boolean;
  try {
    applied = await apply();
  } catch (err) {
    await ProjectLogModel.updateOne({ _id: entryId }, { $set: { "details.result": resultOf(err) } }).catch((e: unknown) =>
      console.warn(`[networks] An entry (${action}) for a change with an unknown outcome could not be marked:`, e),
    );
    throw err;
  }
  if (!applied) {
    await ProjectLogModel.deleteOne({ _id: entryId }).catch((err: unknown) =>
      console.warn(`[networks] An entry (${action}) for a change that did not happen could not be taken back:`, err),
    );
  }
  return applied;
}
