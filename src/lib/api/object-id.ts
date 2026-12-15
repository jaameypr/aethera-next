import { canonicalObjectId } from "@/lib/db/object-id";

/**
 * Ids as a request gives them. The database reads an id in upper-case hex as
 * the same one as its lower-case text, but the panel keeps much by the text:
 * the operations and writes under way on a server, a node's sessions and
 * orders, a server's host. An id is therefore given its one text where it
 * comes in: params in the route wrappers (auth/guards) or with
 * canonicalParams, an id in a query, a body or an action's arguments with
 * requestedId (or canonicalObjectId, which refuses what is none).
 */

/**
 * The route params that hold an ObjectId, by their name. Any other ([key],
 * [...path], [moduleId], ...) is not touched: its upper case means something.
 */
export const OBJECT_ID_PARAMS = [
  "id",
  "backupId",
  "blueprintId",
  "jobId",
  "nodeId",
  "roleId",
  "serverId",
  "userId",
] as const;

/** An id a request named, in its one text; anything that is no ObjectId as it came. */
export function requestedId<T>(value: T): T {
  return (canonicalObjectId(value) as T | null) ?? value;
}

/** A route's or a page's params, with the ids among them (OBJECT_ID_PARAMS) in their one text. */
export function canonicalParams<P extends object>(params: P): P {
  const out: Record<string, unknown> = { ...(params as Record<string, unknown>) };
  for (const name of OBJECT_ID_PARAMS) {
    if (name in out) out[name] = requestedId(out[name]);
  }
  return out as P;
}
