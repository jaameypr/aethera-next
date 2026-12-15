import { HostError } from "@/host/errors";
import { leftOutOf, parseRestCall, type HostMetrics, type RestAnswer } from "@/host/protocol/cloudnet";
import { saidNode, saidService, saidTask } from "./cloudnet-samples";

type Obj = Record<string, unknown>;

/**
 * A CloudNet cluster behind the panel's side of the relay, for the tests of
 * the state: each panel node is one of its nodes, and any of them answers
 * for all. Every call goes through the runner's own parseRestCall and loses
 * what the runner takes out (leftOutOf), so each is one a real runner takes.
 */
export class FakeCluster {
  /** By the panel's id of the node: CloudNet's name of it. */
  readonly names = new Map<string, string>();
  /** The panel nodes whose runner is connected. */
  readonly online = new Set<string>();
  /** The panel nodes whose REST API does not answer. */
  readonly down = new Set<string>();
  /** The panel nodes whose CloudNet has ended: the others say so at once, and list its services no more. */
  readonly dead = new Set<string>();
  /** The panel nodes cut off from the others without a word, and since when: those go on calling them READY, and listing their services. */
  readonly cut = new Map<string, number>();
  services: Obj[] = [saidService("Lobby")];
  tasks: Obj[] = [saidTask("Lobby")];
  players: Obj[] = [];
  draining = new Set<string>();
  bridge = true;
  /** Answers given instead of its own, by path. */
  readonly instead = new Map<string, () => Promise<RestAnswer> | RestAnswer>();
  /** What it was asked: the panel's node and the path, with the offset of a page. */
  readonly asked: string[] = [];
  /** Calls under way at once on one node, at most. */
  busiest = 0;
  private readonly underWay = new Map<string, number>();

  add(nodeId: string, name: string): void {
    this.names.set(nodeId, name);
    this.online.add(nodeId);
  }

  isOnline = (nodeId: string): boolean => this.online.has(nodeId);

  rest = async (nodeId: string, input: unknown): Promise<RestAnswer> => {
    const call = parseRestCall(JSON.parse(JSON.stringify(input)));
    this.asked.push(`${nodeId} ${call.path}${call.query.offset ? `+${call.query.offset}` : ""}`);
    const now = (this.underWay.get(nodeId) ?? 0) + 1;
    this.underWay.set(nodeId, now);
    this.busiest = Math.max(this.busiest, now);
    try {
      // As long as anything takes: what is asked beside it would be seen.
      await new Promise((resolve) => setImmediate(resolve));
      if (!this.online.has(nodeId)) throw new HostError("HOST_UNREACHABLE", "The node cannot be reached right now");
      if (this.down.has(nodeId) || this.dead.has(nodeId)) throw new HostError("CLOUDNET_UNREACHABLE", "CloudNet's REST API cannot be reached");
      const other = this.instead.get(call.path);
      if (other) return await other();
      const names = leftOutOf(call.method, call.path);
      const body = this.answer(nodeId, call.path, call.query);
      if (!body) return json({ title: "Not Found" }, 404);
      return { ...json(body), body: JSON.stringify(body, (name, value: unknown) => (names?.has(name) ? undefined : value)) };
    } finally {
      this.underWay.set(nodeId, this.underWay.get(nodeId)! - 1);
    }
  };

  metrics = async (nodeId: string): Promise<HostMetrics> => {
    if (!this.online.has(nodeId)) throw new HostError("HOST_UNREACHABLE", "The node cannot be reached right now");
    return { cores: 4, load: [0.5, 0.4, 0.3], memory: { total: 8, available: 5 }, disk: { total: 100, free: 60 }, uptimeSeconds: 9 };
  };

  private answer(nodeId: string, path: string, query: Record<string, string>): Obj | null {
    switch (path) {
      case "/api/v3/node":
        return { nodeInfoSnapshot: { node: { uniqueId: this.names.get(nodeId) } } };
      case "/api/v3/cluster":
        return {
          nodes: [...this.names].map(([id, name]) =>
            saidNode(name, { self: id === nodeId, drain: this.draining.has(name), away: this.dead.has(id), at: id === nodeId ? undefined : this.cut.get(id) }),
          ),
        };
      case "/api/v3/service": {
        const gone = new Set([...this.dead].map((id) => this.names.get(id)));
        return { services: this.services.filter((service) => !gone.has(homeOf(service))) };
      }
      case "/api/v3/task":
        return { tasks: this.tasks };
      case "/api/v3/player/online": {
        const from = Number(query.offset);
        return this.bridge ? { onlinePlayers: this.players.slice(from, from + Math.min(25, Number(query.limit))) } : null;
      }
      default:
        return null;
    }
  }
}

/** CloudNet's name of the node a service is on. */
const homeOf = (service: Obj) =>
  (service as { configuration?: { serviceId?: { nodeUniqueId?: string } } }).configuration?.serviceId?.nodeUniqueId;

export function json(body: unknown, status = 200): RestAnswer {
  return { status, contentType: "application/json", body: JSON.stringify(body) };
}

/** Real time, whatever the fake timers do: the database answers on its own. */
export async function until(check: () => boolean, what: string): Promise<void> {
  const end = performance.now() + 10_000;
  while (!check()) {
    if (performance.now() > end) throw new Error(`Not in time: ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
