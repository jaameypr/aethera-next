import type { RoutedContainer, RoutingDocker, RoutingNetwork } from "@/host/routing/docker";

/** An in-memory RoutingDocker: containers and networks the test puts in. */
export class FakeRoutingDocker implements RoutingDocker {
  containers = new Map<string, RoutedContainer>();
  networks = new Map<string, RoutingNetwork>();
  images = new Set<string>();
  dockerVersion = "28.0.0";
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

  async inspectContainer(name: string) {
    return this.containers.get(name) ?? null;
  }
  async listNetworks() {
    return [...this.networks.values()];
  }
  async createNetwork(o: { name: string; labels: Record<string, string>; subnet?: string }) {
    this.calls.push(`createNetwork ${o.name}`);
    this.networks.set(o.name, { name: o.name, labels: o.labels, subnets: o.subnet ? [o.subnet] : [] });
  }
  async removeNetwork(name: string) {
    this.calls.push(`removeNetwork ${name}`);
    this.networks.delete(name);
  }
  async connect(network: string, container: string, o?: { ip?: string }) {
    this.calls.push(`connect ${network} ${container}`);
    const c = this.containers.get(container);
    if (c) c.networks[network] = { ip: o?.ip ?? "10.0.0.9" };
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
    this.addContainer({
      // Each container made has an id of its own, as with Docker.
      id: `id-${name}-${this.calls.length}`,
      name,
      running: false,
      status: "created",
      startedAt: null,
      image: String(body.Image ?? ""),
      labels: (body.Labels ?? {}) as Record<string, string>,
      env: (body.Env ?? []) as string[],
    });
  }
  async start(name: string) {
    this.calls.push(`start ${name}`);
    const c = this.containers.get(name);
    if (c) Object.assign(c, { running: true, status: "running", startedAt: new Date().toISOString() });
  }
  async remove(name: string) {
    this.calls.push(`remove ${name}`);
    this.containers.delete(name);
  }
  async kill(name: string, signal: "HUP") {
    this.calls.push(`kill ${name} ${signal}`);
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
