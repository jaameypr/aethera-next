import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { RouteHoldModel } from "@/lib/db/models/route-hold";
import { NodeModel } from "@/lib/db/models/node";
import { ProjectLogModel } from "@/lib/db/models/project-log";
import { canonicalObjectId } from "@/lib/db/object-id";
import { NODES_LOG_KEY } from "@/lib/constants/nodes";
import { HttpError } from "@/lib/api/errors";
import { LOCAL_HOST_ID } from "@/lib/hosts";
import { withServerNamesLock } from "@/lib/services/server-folders.service";

/**
 * The names held for the projects that gave them up (issue #94), as an
 * admin (admin.system) sees them, and the way out: releasing one makes it
 * free for every project at once.
 */

/** The most holds the list shows (the oldest ends first). */
export const HOLDS_LISTED_MAX = 500;

export const ROUTE_HOLD_NOT_FOUND = "ROUTE_HOLD_NOT_FOUND";
export const ROUTE_HOLD_INVALID = "ROUTE_HOLD_INVALID";

export interface RouteHoldView {
  /** The host's id: "local" or a node's. */
  host: string;
  /** The node's name; null for the panel's machine. */
  hostName: string | null;
  name: string;
  /** The project it is held for; null for one that was deleted. */
  projectKey: string | null;
  /** ISO time the hold ends. */
  until: string;
}

/** The project key of a hold, or null for a deleted project's ("#deleted:<id>"). */
function projectOf(holder: string): string | null {
  return holder.startsWith("#") ? null : holder;
}

/** The names of the nodes among `hosts`, by id. */
async function nodeNames(hosts: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(hosts)].filter((h) => h !== LOCAL_HOST_ID && mongoose.isValidObjectId(h));
  if (ids.length === 0) return new Map();
  const nodes = await NodeModel.find({ _id: { $in: ids } }).select("name").lean<{ _id: unknown; name: string }[]>();
  return new Map(nodes.map((n) => [String(n._id), n.name]));
}

/** The holds that still last, those ending first first (at most HOLDS_LISTED_MAX). */
export async function listRouteHolds(): Promise<RouteHoldView[]> {
  await connectDB();
  const holds = await RouteHoldModel.find({ until: { $gt: new Date() } })
    .sort({ until: 1, host: 1, name: 1 })
    .limit(HOLDS_LISTED_MAX)
    .lean<{ host: string; name: string; projectKey: string; until: Date }[]>();
  const names = await nodeNames(holds.map((h) => h.host));
  return holds.map((h) => ({
    host: h.host,
    hostName: h.host === LOCAL_HOST_ID ? null : (names.get(h.host) ?? null),
    name: h.name,
    projectKey: projectOf(h.projectKey),
    until: h.until.toISOString(),
  }));
}

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** `{ host, name }` of a hold, or 400 ROUTE_HOLD_INVALID. */
function parseHoldRef(value: unknown): { host: string; name: string } {
  const invalid = () => new HttpError(400, 'A hold is { "host": …, "name": … }', ROUTE_HOLD_INVALID);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const { host, name, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length) throw invalid();
  const hostId = host === LOCAL_HOST_ID ? LOCAL_HOST_ID : canonicalObjectId(host);
  if (!hostId || typeof name !== "string" || !NAME.test(name)) throw invalid();
  return { host: hostId, name };
}

/**
 * Releases a name held on a host (404 ROUTE_HOLD_NOT_FOUND for none that
 * still lasts): from now on any project may take it. Under the host's names
 * lock, as every change of its names, and written to the nodes log.
 */
export async function releaseRouteHold(value: unknown, actorId: string): Promise<void> {
  const { host, name } = parseHoldRef(value);
  await connectDB();
  await withServerNamesLock(host, async () => {
    const gone = await RouteHoldModel.findOneAndDelete({ host, name, until: { $gt: new Date() } }).lean<{
      projectKey: string;
    }>();
    if (!gone) throw new HttpError(404, "No name is held there", ROUTE_HOLD_NOT_FOUND);
    const hostName = host === LOCAL_HOST_ID ? LOCAL_HOST_ID : ((await nodeNames([host])).get(host) ?? host);
    await ProjectLogModel.create({
      projectKey: NODES_LOG_KEY,
      action: "ROUTE_HOLD_RELEASED",
      actor: actorId,
      details: { host: hostName, hostId: host, name, projectKey: projectOf(gone.projectKey) },
    });
  });
}
