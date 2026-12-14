import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import mongoose from "mongoose";
import type { IServer } from "@/lib/db/models/server";
import type { IServerMove } from "@/lib/db/models/server-move";

// How players reach a moved server, as the move code works it out: what a
// server gets on the target (planMove: its name there, or a port of its own,
// and the ports checked there), and what players type before and after a
// move as its record says (reachOf). The hosts' routing, domains and
// addresses are given here; nothing else is asked of them.

const hosts = vi.hoisted(() => ({
  routing: {} as Record<string, "on" | "off" | "needs-update">,
  domains: {} as Record<string, string>,
  addresses: {} as Record<string, string>,
  nameFree: true,
}));

vi.mock("@/lib/routing/routes-sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/routing/routes-sync")>()),
  hostRouting: vi.fn(async (host: string) => hosts.routing[host] ?? "off"),
  playersDomainOf: vi.fn(async (host: string) => hosts.domains[host] ?? null),
}));
vi.mock("@/lib/routing/server-routing.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/routing/server-routing.service")>()),
  hostAddressOf: vi.fn(async (host: string) => hosts.addresses[host] ?? null),
  isRouteNameFree: vi.fn(async () => hosts.nameFree),
}));

import { planMove, reachOf } from "@/lib/services/server-move/routing";
import { hostRouting } from "@/lib/routing/routes-sync";
import { isRouteNameFree } from "@/lib/routing/server-routing.service";
import { ServerModel } from "@/lib/db/models/server";

const SOURCE = new mongoose.Types.ObjectId().toString();
const TARGET = new mongoose.Types.ObjectId().toString();

beforeEach(() => {
  hosts.routing = {};
  hosts.domains = {};
  hosts.addresses = { [SOURCE]: "198.51.100.1", [TARGET]: "203.0.113.7" };
  hosts.nameFree = true;
  vi.mocked(hostRouting).mockClear();
  vi.mocked(isRouteNameFree).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function server(fields: Partial<IServer> = {}): IServer {
  return { port: 25570, rconPort: 25575, route: null, ...fields } as IServer;
}

function move(fields: Partial<IServerMove> = {}): IServerMove {
  return {
    serverId: new mongoose.Types.ObjectId(),
    projectKey: "alpha",
    from: SOURCE,
    to: TARGET,
    previousPort: 25570,
    ...fields,
  } as IServerMove;
}

describe("planMove: a server of its own port", () => {
  it("keeps its port: its port and RCON port are checked on the target, and the target's routing is not asked", async () => {
    expect(await planMove(server(), TARGET, undefined, undefined)).toEqual({ route: null, ports: [25570, 25575] });
    expect(hostRouting).not.toHaveBeenCalled();
  });

  it("takes no other port when it is given its own", async () => {
    expect(await planMove(server(), TARGET, 25570, undefined)).toEqual({ route: null, ports: [25570, 25575] });
  });

  it("takes another port, which is checked in place of its own", async () => {
    expect(await planMove(server(), TARGET, 30000, undefined)).toEqual({
      route: null,
      port: 30000,
      ports: [30000, 25575],
    });
  });

  it("is refused another port that is its RCON port", async () => {
    await expect(planMove(server(), TARGET, 25575, undefined)).rejects.toMatchObject({
      statusCode: 400,
      message: "The game port cannot be the server's RCON port",
    });
  });

  it("has only its game port checked when it has no RCON port", async () => {
    expect(await planMove(server({ rconPort: undefined }), TARGET, undefined, undefined)).toEqual({
      route: null,
      ports: [25570],
    });
  });

  it("is given no name on a host that routes, whatever name is asked for", async () => {
    hosts.routing[TARGET] = "on";
    expect(await planMove(server(), TARGET, undefined, "creative")).toEqual({ route: null, ports: [25570, 25575] });
  });
});

describe("planMove: a server reached by name", () => {
  const routed = () => server({ route: { name: "survival" } } as Partial<IServer>);

  it("keeps its name on a host that routes, with only its RCON port checked there", async () => {
    hosts.routing[TARGET] = "on";
    expect(await planMove(routed(), TARGET, undefined, undefined)).toEqual({
      route: { name: "survival" },
      ports: [25575],
    });
    expect(hostRouting).toHaveBeenCalledWith(TARGET);
  });

  it("takes the name asked for on a host that routes", async () => {
    hosts.routing[TARGET] = "on";
    expect(await planMove(routed(), TARGET, undefined, "creative")).toEqual({
      route: { name: "creative" },
      ports: [25575],
    });
  });

  it("takes no port on a host that routes, even one asked for", async () => {
    hosts.routing[TARGET] = "on";
    expect(await planMove(routed(), TARGET, 30000, undefined)).toEqual({ route: { name: "survival" }, ports: [25575] });
  });

  it("checks nothing but a name on a host that routes when it has no RCON port", async () => {
    hosts.routing[TARGET] = "on";
    const noRcon = server({ route: { name: "survival" }, rconPort: undefined } as Partial<IServer>);
    expect(await planMove(noRcon, TARGET, undefined, undefined)).toEqual({ route: { name: "survival" }, ports: [] });
  });

  for (const routing of ["off", "needs-update"] as const) {
    it(`needs a port of its own on a host whose routing is ${routing} (400 PORT_NEEDED)`, async () => {
      hosts.routing[TARGET] = routing;
      await expect(planMove(routed(), TARGET, undefined, undefined)).rejects.toMatchObject({
        statusCode: 400,
        code: "PORT_NEEDED",
        message: "The server is reached by name, which that host does not do: give it a game port of its own there",
      });
    });

    it(`drops its name for the port given on a host whose routing is ${routing}`, async () => {
      hosts.routing[TARGET] = routing;
      expect(await planMove(routed(), TARGET, 30000, "creative")).toEqual({
        route: null,
        port: 30000,
        ports: [30000, 25575],
      });
    });
  }

  it("is refused a port that is its RCON port on a host that does not route", async () => {
    await expect(planMove(routed(), TARGET, 25575, undefined)).rejects.toMatchObject({
      statusCode: 400,
      message: "The game port cannot be the server's RCON port",
    });
  });

  it("may take its own old port on a host that does not route", async () => {
    expect(await planMove(routed(), TARGET, 25570, undefined)).toEqual({
      route: null,
      port: 25570,
      ports: [25570, 25575],
    });
  });
});

describe("reachOf: a move's addresses and target, as its record says", () => {
  it("gives the host's address and the port before and after for a server of its own port", async () => {
    expect(await reachOf(move())).toEqual({
      address: { before: "198.51.100.1:25570", after: "203.0.113.7:25570" },
      target: { routing: "off", nameTaken: false },
    });
    expect(isRouteNameFree).not.toHaveBeenCalled();
  });

  it("gives the port picked for the target after the move", async () => {
    expect((await reachOf(move({ port: 30000 }))).address).toEqual({
      before: "198.51.100.1:25570",
      after: "203.0.113.7:30000",
    });
  });

  it("gives the name under each host's players' domain for a server reached by name on both", async () => {
    hosts.domains = { [SOURCE]: "a.example.com", [TARGET]: "b.example.com" };
    hosts.routing[TARGET] = "on";
    const m = move({ previousRoute: { name: "survival" }, route: { name: "creative" } } as Partial<IServerMove>);
    expect(await reachOf(m)).toEqual({
      address: { before: "survival.a.example.com", after: "creative.b.example.com" },
      target: { routing: "on", nameTaken: false },
    });
    expect(isRouteNameFree).toHaveBeenCalledWith(TARGET, "creative", m.serverId.toString(), "alpha");
  });

  it("says the name the server gets on the target is taken there", async () => {
    hosts.domains = { [TARGET]: "b.example.com" };
    hosts.routing[TARGET] = "on";
    hosts.nameFree = false;
    const m = move({ previousRoute: { name: "survival" }, route: { name: "survival" } } as Partial<IServerMove>);
    expect((await reachOf(m)).target).toEqual({ routing: "on", nameTaken: true });
  });

  it("gives the name before and the port of its own after for a server whose name is dropped", async () => {
    hosts.domains = { [SOURCE]: "a.example.com" };
    const m = move({ previousRoute: { name: "survival" }, port: 30000 } as Partial<IServerMove>);
    expect((await reachOf(m)).address).toEqual({ before: "survival.a.example.com", after: "203.0.113.7:30000" });
  });

  it("knows no address on a host without a players' domain, or without an address", async () => {
    hosts.addresses = {};
    const m = move({ previousRoute: { name: "survival" }, route: { name: "survival" } } as Partial<IServerMove>);
    expect((await reachOf(m)).address).toEqual({ before: null, after: null });
    expect((await reachOf(move())).address).toEqual({ before: null, after: null });
  });

  it("takes the server's port now for a move from before moves kept it", async () => {
    const findById = vi.spyOn(ServerModel, "findById").mockReturnValue({
      select: () => ({ lean: async () => ({ port: 25590 }) }),
    } as never);
    const m = move({ previousPort: undefined });
    expect((await reachOf(m)).address).toEqual({ before: "198.51.100.1:25590", after: "203.0.113.7:25590" });
    expect(findById).toHaveBeenCalledWith(m.serverId);
  });

  it("knows no port for a move from before moves kept it whose server is gone, but the one picked for the target", async () => {
    vi.spyOn(ServerModel, "findById").mockReturnValue({ select: () => ({ lean: async () => null }) } as never);
    expect((await reachOf(move({ previousPort: undefined }))).address).toEqual({ before: null, after: null });
    expect((await reachOf(move({ previousPort: undefined, port: 30000 }))).address).toEqual({
      before: null,
      after: "203.0.113.7:30000",
    });
  });
});
