import { bool, containerId, fail, list, object, whole } from "./check";
import { isPlainName } from "../paths";

/**
 * What a runner did on its own while the panel could not be reached (design
 * 6.6, "acting alone"), reported at its next connection. Each item has an id
 * of its own; the panel answers the ids it took, and the runner forgets those.
 *
 *   booted         the node booted (a new kernel boot id) and the runner went
 *                  through its list
 *   boot-started   it started the kept container of a server set to start
 *                  with the host
 *   boot-missing   such a server has no container to start: the panel builds one
 *   boot-failed    starting it failed
 *   crash-stopped  a server crashed `count` times in a row and was stopped
 *   clean-stopped  a server was stopped from inside it (a /stop in the game),
 *                  and the runner kept it stopped as the panel would have:
 *                  Docker's restart policy had started it again (protocol 5)
 */

export const REPORT_ITEMS_MAX = 200;
export const ALONE_ITEM_ID = /^[A-Za-z0-9_-]{22}$/;

export interface AloneServer {
  projectKey: string;
  identifier: string;
}

interface Base {
  id: string;
  /** Milliseconds since the epoch, on the node's clock. */
  at: number;
}

export type AloneItem =
  | (Base & { type: "booted" })
  | (Base & { type: "boot-started"; server: AloneServer; containerId: string })
  | (Base & { type: "boot-missing"; server: AloneServer })
  | (Base & { type: "boot-failed"; server: AloneServer; containerId: string })
  | (Base & {
      type: "crash-stopped";
      server: AloneServer;
      containerId: string;
      count: number;
      exitCode: number;
      oom: boolean;
      /** The first crash of the row. */
      firstAt: number;
    })
  | (Base & { type: "clean-stopped"; server: AloneServer; containerId: string });

function serverOf(value: unknown): AloneServer {
  const o = object(value, ["projectKey", "identifier"]);
  for (const part of [o.projectKey, o.identifier]) {
    if (!isPlainName(part) || part.startsWith(".") || part.length > 64) fail("Not a server");
  }
  return { projectKey: o.projectKey as string, identifier: o.identifier as string };
}

function time(value: unknown): number {
  return whole(value, 0, Number.MAX_SAFE_INTEGER, "a time");
}

export function parseAloneItem(value: unknown): AloneItem {
  const type = (value as { type?: unknown } | null)?.type;
  const base = (o: Record<string, unknown>): Base => {
    if (typeof o.id !== "string" || !ALONE_ITEM_ID.test(o.id)) fail("Not an item id");
    return { id: o.id, at: time(o.at) };
  };
  switch (type) {
    case "booted": {
      const o = object(value, ["id", "type", "at"]);
      return { ...base(o), type };
    }
    case "boot-started":
    case "boot-failed":
    case "clean-stopped": {
      const o = object(value, ["id", "type", "at", "server", "containerId"]);
      return { ...base(o), type, server: serverOf(o.server), containerId: containerId(o.containerId) };
    }
    case "boot-missing": {
      const o = object(value, ["id", "type", "at", "server"]);
      return { ...base(o), type, server: serverOf(o.server) };
    }
    case "crash-stopped": {
      const o = object(value, ["id", "type", "at", "server", "containerId", "count", "exitCode", "oom", "firstAt"]);
      return {
        ...base(o),
        type,
        server: serverOf(o.server),
        containerId: containerId(o.containerId),
        count: whole(o.count, 1, 1_000_000, "a count"),
        exitCode: whole(o.exitCode, -1, 1_000_000, "an exit code"),
        oom: bool(o.oom, "out of memory"),
        firstAt: time(o.firstAt),
      };
    }
    default:
      fail("Not something a runner does alone");
  }
}

export function parseReport(body: unknown): AloneItem[] {
  const o = object(body, ["items"]);
  return list(o.items, REPORT_ITEMS_MAX, "items").map(parseAloneItem);
}
