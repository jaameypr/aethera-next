import { HostError } from "@/host/errors";
import { leftOutOf, parseRestCall, type RestAnswer } from "@/host/protocol/cloudnet";
import { saidService } from "./cloudnet-samples";
import { FakeCluster, json } from "./fake-cluster";

type Obj = Record<string, unknown>;
interface Said extends Obj {
  configuration: { autoDeleteOnStop: boolean; staticService: boolean; serviceId: { taskName: string; taskServiceId: number; uniqueId: string } };
  lifeCycle: string;
  connectedTime: number;
  processSnapshot: { pid: number };
}

/**
 * A cluster whose services can be changed (#59), with what was measured on a
 * real CloudNet 4.0.0-RC17: 204 for everything that names a service, a stop
 * that deletes a service unless it is kept, a server that goes on running
 * for a while after its own `stop` (letStop), a command that nobody reads
 * when the service does not run, and a new service with the lowest free
 * number and an id of its own.
 */
export class FakeServices extends FakeCluster {
  /** What reached the consoles: the service's id and the line. */
  readonly written: [string, string][] = [];
  /** The last lines of each console, by id. */
  readonly lines = new Map<string, string[]>();
  /** The calls that change something, as (method, path and query). */
  readonly changes: string[] = [];
  /** Runs when a call that changes something comes in, before it does. */
  beforeChange: () => Promise<void> | void = () => {};
  /** It makes a service and leaves it there, though it was told to start it, as it was seen to do now and then. */
  leavesNew = false;
  private made = 100;
  private runs = 0;
  private readonly stopping: string[] = [];

  constructor() {
    super();
    const below = this.rest;
    this.rest = async (nodeId, input) => {
      const call = parseRestCall(JSON.parse(JSON.stringify(input)));
      if (!call.path.startsWith("/api/v3/service/")) return below(nodeId, input);
      this.asked.push(`${nodeId} ${call.path}`);
      if (!this.online.has(nodeId)) throw new HostError("HOST_UNREACHABLE", "The node cannot be reached right now");
      if (this.down.has(nodeId)) throw new HostError("CLOUDNET_UNREACHABLE", "CloudNet's REST API cannot be reached");
      if (call.method !== "GET") {
        this.changes.push(`${call.method} ${call.path}${call.query.target ? `?target=${call.query.target}` : ""}`);
        await this.beforeChange();
      }
      const other = this.instead.get(call.path);
      if (other) return other();
      const answer = this.ofService(call.path, call.query, call.body);
      const names = leftOutOf(call.method, call.path);
      return names ? { ...answer, body: JSON.stringify(JSON.parse(answer.body), (name, value: unknown) => (names.has(name) ? undefined : value)) } : answer;
    };
  }

  private get said(): Said[] {
    return this.services as Said[];
  }

  private ofService(path: string, query: Record<string, string>, body: unknown): RestAnswer {
    if (path === "/api/v3/service/create/taskName") return this.create((body as { taskName: string }).taskName);
    const [id, what] = path.split("/").slice(4);
    const service = this.said.find((one) => one.configuration.serviceId.uniqueId === id);
    if (!service) return json({ status: 404, type: "service-not-found", title: "Service Not Found", detail: `The requested service ${id} was not found.` }, 404);
    if (what === undefined) return json(service);
    if (what === "logLines") return json({ lines: this.lines.get(id) ?? [] });
    if (what === "command") {
      const { command } = body as { command: string };
      if (service.lifeCycle === "RUNNING") {
        this.written.push([id, command]);
        // Until it has ended, it reads as running and online.
        if (["stop", "end", "shutdown"].includes(command)) this.stopping.push(id);
      }
    } else if (query.target === "start") {
      if (service.lifeCycle !== "RUNNING") this.run(service);
    } else {
      this.end(service);
    }
    return { status: 204, contentType: null, body: "" };
  }

  /** The services that were told to stop by their own command have done so. */
  letStop(): void {
    for (const id of this.stopping.splice(0)) {
      const service = this.said.find((one) => one.configuration.serviceId.uniqueId === id);
      if (service) this.end(service);
    }
  }

  private run(service: Said): void {
    Object.assign(service, { lifeCycle: "RUNNING", connectedTime: 1_797_000_009_000 + this.runs++ });
    service.processSnapshot.pid = 4343;
  }

  private end(service: Said): void {
    if (service.configuration.autoDeleteOnStop) this.services = this.services.filter((one) => one !== service);
    Object.assign(service, { lifeCycle: "PREPARED", connectedTime: -1 });
    service.processSnapshot.pid = -1;
  }

  private create(task: string): RestAnswer {
    const template = this.tasks.find((one) => one.name === task);
    if (!template) return json({ status: 404, type: "task-not-found", title: "Task Not Found" }, 404);
    const taken = this.said.map((one) => one.configuration.serviceId).filter((id) => id.taskName === task).map((id) => id.taskServiceId);
    let number = 1;
    while (taken.includes(number)) number++;
    const service = saidService(task, {
      number,
      isStatic: template.staticServices === true,
      autoDeleteOnStop: template.autoDeleteOnStop !== false,
      lifeCycle: "PREPARED",
      connectedTime: -1,
      pid: -1,
      properties: {},
    }) as Said;
    service.configuration.serviceId.uniqueId = `cccccccc-0000-4000-8000-${String(this.made++).padStart(12, "0")}`;
    this.services = [...this.services, service];
    const answer = json({ state: "CREATED", creationId: service.configuration.serviceId.uniqueId, serviceInfo: structuredClone(service) }, 201);
    if (!this.leavesNew) this.run(service);
    return answer;
  }
}
