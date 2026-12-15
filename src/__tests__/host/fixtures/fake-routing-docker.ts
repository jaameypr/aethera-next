import type { RoutedContainer, RoutingDocker, RoutingNetwork } from "@/host/routing/docker";

/** An in-memory RoutingDocker: containers and networks the test puts in. */
export class FakeRoutingDocker implements RoutingDocker {
  containers = new Map<string, RoutedContainer>();
  networks = new Map<string, RoutingNetwork>();
  images = new Set<string>();
  dockerVersion = "28.0.0";
  /** This machine's address on Docker's bridge. */
  bridge: string | null = "172.17.0.1";
  calls: string[] = [];
  private listeners = new Set<(e: { action: "create" | "destroy"; labels: Record<string, string> }) => void>();
  private opened = new Set<() => void>();

  addContainer(c: Partial<RoutedContainer> & { name: string }): RoutedContainer {
    const full: RoutedContainer = {
      id: `id-${c.name}`,
      running: true,
      status: "running",
      startedAt: "2026-01-01T00:00:00Z",
      image: "itzg/minecraft-server",
      labels: {},
      env: [],
      networks: {},
      binds: [],
      ...c,
    };
    this.containers.set(full.name, full);
    return full;
  }

  addNetwork(n: Partial<RoutingNetwork> & { name: string }): void {
    this.networks.set(n.name, { labels: {}, subnets: [], ...n });
  }

  emit(e: { action: "create" | "destroy"; labels: Record<string, string> }): void {
    for (const l of this.listeners) l(e);
  }

  /** Docker's event stream is open again (after a Docker restart): what the adapter tells its follower. */
  reopen(): void {
    for (const o of this.opened) o();
  }

  /** How many follow Docker's events now. */
  get following(): number {
    return this.listeners.size;
  }

  /** Called after each inspect, before the caller acts: a test swaps a container under the name here. */
  afterInspect: ((name: string) => void) | null = null;
  /** Called right after a container is made, before the caller starts or connects it. */
  afterCreate: ((name: string) => void) | null = null;
  /** Each start, remove, kill and connect with the id of the container it reached. */
  acted: string[] = [];

  async inspectContainer(name: string) {
    const c = this.containers.get(name) ?? null;
    this.afterInspect?.(name);
    return c;
  }

  /** A container by name or id, as Docker finds it. */
  protected find(ref: string): RoutedContainer | undefined {
    return this.containers.get(ref) ?? [...this.containers.values()].find((c) => c.id === ref);
  }

  /** In `calls` a container is named by its name when found (by name or id), else as it was asked for. */
  private named(ref: string): string {
    return this.find(ref)?.name ?? ref;
  }
  async listNetworks() {
    return [...this.networks.values()];
  }
  async bridgeGateway() {
    this.calls.push("bridgeGateway");
    return this.bridge;
  }
  /** The bridge a network was made with a name for. */
  bridges = new Map<string, string>();
  async createNetwork(o: { name: string; labels: Record<string, string>; subnet?: string; bridge?: string }) {
    this.calls.push(`createNetwork ${o.name}`);
    if (o.bridge) this.bridges.set(o.name, o.bridge);
    this.networks.set(o.name, { name: o.name, labels: o.labels, subnets: o.subnet ? [o.subnet] : [] });
  }
  async removeNetwork(name: string) {
    this.calls.push(`removeNetwork ${name}`);
    this.networks.delete(name);
  }
  async connect(network: string, container: string, o?: { ip?: string }) {
    this.calls.push(`connect ${network} ${this.named(container)}`);
    const c = this.find(container);
    if (!c) throw new Error(`No such container: ${container}`);
    this.acted.push(`connect ${c.id}`);
    c.networks[network] = { ip: o?.ip ?? "10.0.0.9" };
  }
  async disconnect(network: string, container: string) {
    this.calls.push(`disconnect ${network} ${container}`);
    delete this.containers.get(container)?.networks[network];
  }
  async containersOn(network: string) {
    return [...this.containers.values()].filter((c) => network in c.networks).map((c) => c.name);
  }
  async createContainer(name: string, body: Record<string, unknown>) {
    this.calls.push(`createContainer ${name}`);
    // As Docker: a name that is taken is a conflict.
    if (this.containers.has(name)) throw new Error(`Conflict. The container name "/${name}" is already in use`);
    const made = this.addContainer({
      // Each container made has an id of its own, as with Docker.
      id: `id-${name}-${this.calls.length}`,
      name,
      running: false,
      status: "created",
      startedAt: null,
      image: String(body.Image ?? ""),
      labels: (body.Labels ?? {}) as Record<string, string>,
      env: (body.Env ?? []) as string[],
      binds: ((body.HostConfig as { Binds?: string[] } | undefined)?.Binds ?? []).map(String),
    });
    this.afterCreate?.(name);
    return made.id;
  }
  async start(ref: string) {
    this.calls.push(`start ${this.named(ref)}`);
    const c = this.find(ref);
    if (!c) throw new Error(`No such container: ${ref}`);
    this.acted.push(`start ${c.id}`);
    Object.assign(c, { running: true, status: "running", startedAt: new Date().toISOString() });
  }
  async remove(ref: string) {
    this.calls.push(`remove ${this.named(ref)}`);
    const c = this.find(ref);
    // As the adapter: one that is not there is no error.
    if (c) {
      this.acted.push(`remove ${c.id}`);
      this.containers.delete(c.name);
    }
  }
  async kill(ref: string, signal: "HUP") {
    this.calls.push(`kill ${this.named(ref)} ${signal}`);
    const c = this.find(ref);
    if (!c) throw new Error(`No such container: ${ref}`);
    this.acted.push(`kill ${c.id}`);
  }
  async hasImage(image: string) {
    return this.images.has(image);
  }
  async pull(image: string) {
    this.calls.push(`pull ${image}`);
    this.images.add(image);
  }
  async version() {
    return this.dockerVersion;
  }
  async logs() {
    return [];
  }
  events(onEvent: (e: { action: "create" | "destroy"; labels: Record<string, string> }) => void, onOpen?: () => void) {
    this.listeners.add(onEvent);
    if (onOpen) this.opened.add(onOpen);
    return () => {
      this.listeners.delete(onEvent);
      if (onOpen) this.opened.delete(onOpen);
    };
  }
}
