import { describe, it, expect } from "vitest";
import { FakeRoutingDocker } from "./fixtures/fake-routing-docker";
import {
  NO_ROOM_TEXT,
  ensureRouterNetwork,
  ensureProjectNetwork,
  routerAddressOn,
  projectNetworks,
  cleanUpProjectNetworks,
} from "@/host/routing/networks";
import { parseRoutingSubnet, ROUTER_BRIDGE, ROUTER_NAME, ROUTER_NET } from "@/host/rules/routing";
import { HostError } from "@/host/errors";

const DEFAULT = parseRoutingSubnet(undefined);
const routeNet = (p: string, subnet?: string) => ({
  name: `aethera-route-${p}`,
  labels: { "aethera.type": "route-net", "aethera.project": p },
  subnets: subnet ? [subnet] : [],
});

describe("project networks", () => {
  it("creates the router network once, from Docker's pool", async () => {
    const docker = new FakeRoutingDocker();
    await ensureRouterNetwork(docker);
    await ensureRouterNetwork(docker);
    expect(docker.calls.filter((c) => c.startsWith("createNetwork"))).toEqual([`createNetwork ${ROUTER_NET}`]);
    expect(docker.networks.get(ROUTER_NET)?.labels).toEqual({ "aethera.type": "router-net" });
    expect(docker.networks.get(ROUTER_NET)?.subnets).toEqual([]);
  });

  it("gives the router's network a bridge of one name, again after routing was off, and no project's", async () => {
    const docker = new FakeRoutingDocker();
    await ensureRouterNetwork(docker);
    await docker.removeNetwork(ROUTER_NET);
    docker.bridges.clear();
    await ensureRouterNetwork(docker);
    await ensureProjectNetwork(docker, "p1", DEFAULT);
    expect([...docker.bridges]).toEqual([[ROUTER_NET, ROUTER_BRIDGE]]);
    // What Linux takes for an interface, and the install script's firewall for a bridge of Docker's.
    expect(ROUTER_BRIDGE).toMatch(/^br-[a-z-]{1,12}$/);
    // Never one Docker would make itself.
    expect(ROUTER_BRIDGE).not.toMatch(/^br-[0-9a-f]{12}$/);
  });

  it("takes the lowest /24 that no network overlaps", async () => {
    const docker = new FakeRoutingDocker();
    docker.addNetwork({ name: "other-a", subnets: ["10.213.0.0/24"] });
    docker.addNetwork({ name: "other-b", subnets: ["10.213.1.0/25", "fd00::/64"] });
    const made = await ensureProjectNetwork(docker, "p1", DEFAULT);
    expect(made).toEqual({ name: "aethera-route-p1", router: "10.213.2.2" });
    const net = docker.networks.get("aethera-route-p1")!;
    expect(net.subnets).toEqual(["10.213.2.0/24"]);
    expect(net.labels).toEqual({ "aethera.type": "route-net", "aethera.project": "p1" });
  });

  it("passes gateway .1 and ip range .128/25 to Docker", async () => {
    const docker = new FakeRoutingDocker();
    const seen: unknown[] = [];
    const create = docker.createNetwork.bind(docker);
    docker.createNetwork = async (o) => {
      seen.push(o);
      await create(o);
    };
    await ensureProjectNetwork(docker, "p1", DEFAULT);
    expect(seen).toEqual([
      {
        name: "aethera-route-p1",
        labels: { "aethera.type": "route-net", "aethera.project": "p1" },
        subnet: "10.213.0.0/24",
        gateway: "10.213.0.1",
        ipRange: "10.213.0.128/25",
      },
    ]);
  });

  it("tries the next /24 when Docker says the pool overlaps", async () => {
    const docker = new FakeRoutingDocker();
    const create = docker.createNetwork.bind(docker);
    let failed = false;
    docker.createNetwork = async (o) => {
      if (!failed) {
        failed = true;
        throw new Error("Pool overlaps with other one on this address space");
      }
      await create(o);
    };
    const made = await ensureProjectNetwork(docker, "p1", DEFAULT);
    expect(made.router).toBe("10.213.1.2");
    expect(docker.networks.get("aethera-route-p1")?.subnets).toEqual(["10.213.1.0/24"]);
  });

  it("passes on any other create error", async () => {
    const docker = new FakeRoutingDocker();
    docker.createNetwork = async () => {
      throw new Error("daemon is gone");
    };
    await expect(ensureProjectNetwork(docker, "p1", DEFAULT)).rejects.toThrow("daemon is gone");
  });

  it("reuses its own network and refuses one of that name that is not Aethera's", async () => {
    const docker = new FakeRoutingDocker();
    docker.addNetwork(routeNet("p1", "10.213.7.0/24"));
    expect(await ensureProjectNetwork(docker, "p1", DEFAULT)).toEqual({ name: "aethera-route-p1", router: "10.213.7.2" });
    expect(docker.calls).toEqual([]);

    docker.addNetwork({ name: "aethera-route-p2", labels: {}, subnets: ["10.213.8.0/24"] });
    await expect(ensureProjectNetwork(docker, "p2", DEFAULT)).rejects.toMatchObject({
      code: "REFUSED",
      message: "A network named aethera-route-p2 is not Aethera's: remove or rename it, then deploy the server again",
    });
    docker.addNetwork({ name: "aethera-route-p3", labels: { "aethera.type": "route-net", "aethera.project": "other" }, subnets: [] });
    await expect(ensureProjectNetwork(docker, "p3", DEFAULT)).rejects.toBeInstanceOf(HostError);
  });

  it("says so when its own project network has no IPv4 range, rather than that it is not Aethera's", async () => {
    const docker = new FakeRoutingDocker();
    docker.addNetwork({ ...routeNet("p1"), subnets: ["fd00::/64"] });
    await expect(ensureProjectNetwork(docker, "p1", DEFAULT)).rejects.toMatchObject({
      code: "REFUSED",
      message: "Aethera's network aethera-route-p1 has no IPv4 range for the router: remove it, then deploy the server again",
    });
  });

  it("takes a project network only under its project's own name: never aethera-net or another name, whatever its labels", async () => {
    const docker = new FakeRoutingDocker();
    docker.addNetwork(routeNet("p1", "10.213.4.0/24"));
    docker.addNetwork({ ...routeNet("p2", "10.213.5.0/24"), name: "aethera-net" });
    docker.addNetwork({ ...routeNet("p3", "10.213.6.0/24"), name: "aethera-route-p4" });
    expect(await projectNetworks(docker)).toEqual([{ name: "aethera-route-p1", router: "10.213.4.2" }]);
    expect(await routerAddressOn(docker, "p4")).toBeNull();
    expect(await cleanUpProjectNetworks(docker)).toEqual(["aethera-route-p1"]);
    expect([...docker.networks.keys()].sort()).toEqual(["aethera-net", "aethera-route-p4"]);
  });

  it("uses an aethera-router-net only when it carries Aethera's label", async () => {
    const docker = new FakeRoutingDocker();
    docker.addNetwork({ name: ROUTER_NET, labels: {}, subnets: ["172.30.0.0/16"] });
    await expect(ensureRouterNetwork(docker)).rejects.toMatchObject({
      code: "REFUSED",
      message: "A network named aethera-router-net is not Aethera's: remove or rename it, then apply the routing again",
    });
    expect(docker.calls).toEqual([]);
  });

  it("refuses the 257th project with the default range", async () => {
    const docker = new FakeRoutingDocker();
    for (let i = 0; i < 256; i++) await ensureProjectNetwork(docker, `p${i}`, DEFAULT);
    expect(docker.networks.get("aethera-route-p255")?.subnets).toEqual(["10.213.255.0/24"]);
    await expect(ensureProjectNetwork(docker, "p256", DEFAULT)).rejects.toMatchObject({ message: NO_ROOM_TEXT });
  });

  it("refuses when a bigger network covers the whole range", async () => {
    const docker = new FakeRoutingDocker();
    docker.addNetwork({ name: "big", subnets: ["10.0.0.0/8"] });
    await expect(ensureProjectNetwork(docker, "p1", DEFAULT)).rejects.toMatchObject({ message: NO_ROOM_TEXT });
    expect(docker.calls).toEqual([]);
  });

  it("gives the router's address and lists the project networks", async () => {
    const docker = new FakeRoutingDocker();
    docker.addNetwork(routeNet("p1", "10.213.4.0/24"));
    docker.addNetwork(routeNet("nosubnet"));
    docker.addNetwork({ name: "aethera-route-x", labels: {}, subnets: ["10.213.5.0/24"] });
    expect(await routerAddressOn(docker, "p1")).toBe("10.213.4.2");
    expect(await routerAddressOn(docker, "none")).toBeNull();
    expect(await routerAddressOn(docker, "x")).toBeNull();
    expect(await projectNetworks(docker)).toEqual([{ name: "aethera-route-p1", router: "10.213.4.2" }]);
  });

  it("removes a project network only when nothing but the router is on it, stopped containers counted", async () => {
    const docker = new FakeRoutingDocker();
    for (const p of ["empty", "router-only", "busy", "stopped"]) docker.addNetwork(routeNet(p, "10.213.0.0/24"));
    docker.addContainer({ name: ROUTER_NAME, networks: { "aethera-route-router-only": { ip: "1" }, "aethera-route-busy": { ip: "2" }, "aethera-route-stopped": { ip: "3" } } });
    docker.addContainer({ name: "aethera-mc-busy-a", networks: { "aethera-route-busy": { ip: "4" } } });
    docker.addContainer({ name: "aethera-mc-stopped-a", running: false, status: "exited", networks: { "aethera-route-stopped": { ip: "5" } } });

    const removed = await cleanUpProjectNetworks(docker);
    expect(removed.sort()).toEqual(["aethera-route-empty", "aethera-route-router-only"]);
    expect([...docker.networks.keys()].sort()).toEqual(["aethera-route-busy", "aethera-route-stopped"]);
    expect(docker.calls).toContain(`disconnect aethera-route-router-only ${ROUTER_NAME}`);
    expect(docker.calls).not.toContain(`disconnect aethera-route-busy ${ROUTER_NAME}`);
  });

  it("ignores a router that is not connected", async () => {
    const docker = new FakeRoutingDocker();
    docker.addNetwork(routeNet("p1", "10.213.0.0/24"));
    docker.disconnect = async () => {
      throw new Error("container is not connected to network aethera-route-p1");
    };
    expect(await cleanUpProjectNetworks(docker)).toEqual(["aethera-route-p1"]);
  });

  it("never removes a network without Aethera's labels", async () => {
    const docker = new FakeRoutingDocker();
    docker.addNetwork({ name: "aethera-route-plain", labels: {}, subnets: [] });
    docker.addNetwork({ name: "bridge", labels: { "aethera.type": "router-net" }, subnets: [] });
    docker.addNetwork({ name: "half", labels: { "aethera.type": "route-net" }, subnets: [] });
    expect(await cleanUpProjectNetworks(docker)).toEqual([]);
    expect(docker.networks.size).toBe(3);
  });
});
