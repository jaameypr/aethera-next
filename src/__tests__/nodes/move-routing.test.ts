import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import mongoose from "mongoose";
import type { IServer } from "@/lib/db/models/server";
import type { IServerMove } from "@/lib/db/models/server-move";

// How players reach a moved server, as the move code works it out: what a
// server gets on the target (planMove: its name there, or a port of its own,
// and the ports checked there), what its record gets on the target, back on
// the source, or there again after a give-up (onTarget, onSource,
// againOnTarget), what players type before and after a move as its record
// says (reachOf, addressChange), and what the move dialog is shown before
// one starts (movePreview). The hosts' routing, domains and addresses are
// given here, as are the server's record and who may move it; nothing else
// is asked of them.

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
// movePreview: no database; the server's record is given by findById below.
vi.mock("@/lib/db/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/connection")>()),
  connectDB: vi.fn(async () => undefined),
}));
vi.mock("@/lib/services/project-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/project-access")>()),
  assertProjectAdmin: vi.fn(async () => undefined),
}));
vi.mock("@/lib/nodes/node.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/node.service")>()),
  placementFor: vi.fn(async () => undefined),
}));

import {
  addressChange,
  againOnTarget,
  movePreview,
  onSource,
  onTarget,
  planMove,
  reachOf,
} from "@/lib/services/server-move/routing";
import { hostRouting } from "@/lib/routing/routes-sync";
import { isRouteNameFree } from "@/lib/routing/server-routing.service";
import { assertProjectAdmin } from "@/lib/services/project-access";
import { placementFor } from "@/lib/nodes/node.service";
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
  vi.mocked(assertProjectAdmin).mockClear();
  vi.mocked(placementFor).mockClear();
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

  it("knows no address by name on a host without a players' domain, though the host has an address", async () => {
    // Both hosts have an address (beforeEach); neither has a domain.
    const m = move({ previousRoute: { name: "survival" }, route: { name: "survival" } } as Partial<IServerMove>);
    expect((await reachOf(m)).address).toEqual({ before: null, after: null });
  });

  it("knows no address by port on a host without an address, though the host has a players' domain", async () => {
    hosts.addresses = {};
    hosts.domains = { [SOURCE]: "a.example.com", [TARGET]: "b.example.com" };
    expect((await reachOf(move({ port: 30000 }))).address).toEqual({ before: null, after: null });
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

describe("onTarget: what the record gets on the target with the switch", () => {
  it("renames the route of a record reached by name, under the target's routeKey", () => {
    const m = move({ previousRoute: { name: "survival" }, route: { name: "creative" } } as Partial<IServerMove>);
    expect(onTarget(m, { route: { name: "survival" } } as IServer)).toEqual({
      set: { "route.name": "creative", routeKey: `${TARGET}:creative` },
      unset: {},
    });
  });

  it("gives a new route to a record that is not reached by name now", () => {
    const m = move({ previousRoute: { name: "survival" }, route: { name: "survival" } } as Partial<IServerMove>);
    const there = { set: { route: { name: "survival" }, routeKey: `${TARGET}:survival` }, unset: {} };
    expect(onTarget(m, { route: null } as IServer)).toEqual(there);
    expect(onTarget(m, null)).toEqual(there);
  });

  it("gives the port picked there to a server of its own port", () => {
    expect(onTarget(move({ port: 30000 }), { route: null } as IServer)).toEqual({ set: { port: 30000 }, unset: {} });
  });

  it("changes nothing for a server that keeps its own port", () => {
    expect(onTarget(move(), { route: null } as IServer)).toEqual({ set: {}, unset: {} });
  });

  it("drops the route of a server reached by name that gets a port of its own there", () => {
    const m = move({ previousRoute: { name: "survival" }, port: 30000 } as Partial<IServerMove>);
    expect(onTarget(m, { route: { name: "survival" } } as IServer)).toEqual({
      set: { port: 30000 },
      unset: { route: 1, routeKey: 1 },
    });
  });
});

describe("onSource: what the record gets back on the source", () => {
  it("gives back the route it had there, under the source's routeKey, with its port then", () => {
    const m = move({ previousRoute: { name: "survival" }, route: { name: "creative" } } as Partial<IServerMove>);
    expect(onSource(m, { route: { name: "creative" } } as IServer)).toEqual({
      set: { "route.name": "survival", routeKey: `${SOURCE}:survival`, port: 25570 },
      unset: {},
    });
  });

  it("gives a new route, on the router's port, to a record without one and a move that kept no port", () => {
    const m = move({ previousRoute: { name: "survival" }, previousPort: undefined } as Partial<IServerMove>);
    expect(onSource(m, { route: null } as IServer)).toEqual({
      set: { route: { name: "survival" }, routeKey: `${SOURCE}:survival`, port: 25565 },
      unset: {},
    });
  });

  it("gives back its port and no route to a server of its own port: a name it took on the target stays there", () => {
    expect(onSource(move({ port: 30000 }), { route: { name: "lobby" } } as IServer)).toEqual({
      set: { port: 25570 },
      unset: { route: 1, routeKey: 1 },
    });
  });

  it("drops the route and keeps the port of a move from before moves kept it", () => {
    expect(onSource(move({ previousPort: undefined }), null)).toEqual({ set: {}, unset: { route: 1, routeKey: 1 } });
  });

  it("owes the PROXY switch of the source's folder again when the record lost it", () => {
    const routed = move({ previousRoute: { name: "survival" }, previousProxySetUp: "paper" } as Partial<IServerMove>);
    expect(onSource(routed, { route: null } as IServer).set).toMatchObject({ proxySetUp: "paper" });
    const own = move({ previousProxySetUp: "fabric" } as Partial<IServerMove>);
    expect(onSource(own, null)).toEqual({ set: { port: 25570, proxySetUp: "fabric" }, unset: { route: 1, routeKey: 1 } });
  });

  it("keeps the PROXY switch of a record that still has one, and owes the source's beside it (#93)", () => {
    const m = move({ previousProxySetUp: "paper" } as Partial<IServerMove>);
    expect(onSource(m, { route: null, proxySetUp: "neoforge" } as IServer)).toEqual({
      set: { port: 25570, proxyStillOn: ["paper"] },
      unset: { route: 1, routeKey: 1 },
    });
    // Owed already: nothing to write.
    expect(onSource(m, { route: null, proxySetUp: "neoforge", proxyStillOn: ["paper"] } as IServer)).toEqual({
      set: { port: 25570 },
      unset: { route: 1, routeKey: 1 },
    });
  });

  it("owes again the kinds the source's folder still had on, with those the record owes (#93)", () => {
    const m = move({ previousProxySetUp: "fabric", previousProxyStillOn: ["paper"] } as Partial<IServerMove>);
    expect(onSource(m, null)).toEqual({
      set: { port: 25570, proxySetUp: "fabric", proxyStillOn: ["paper"] },
      unset: { route: 1, routeKey: 1 },
    });
    const only = move({ previousProxyStillOn: ["paper"] } as Partial<IServerMove>);
    expect(onSource(only, { route: null, proxyStillOn: ["neoforge"] } as IServer).set).toEqual({
      port: 25570,
      proxyStillOn: ["neoforge", "paper"],
    });
  });
});

describe("againOnTarget: what the record gets on the target again when going back is given up", () => {
  it("gives back the route it had there, under the target's routeKey, with its port then", () => {
    const m = move({ targetRoute: { name: "lobby" }, targetPort: 25580 } as Partial<IServerMove>);
    expect(againOnTarget(m, { route: { name: "survival" } } as IServer)).toEqual({
      set: { "route.name": "lobby", routeKey: `${TARGET}:lobby`, port: 25580 },
      unset: {},
    });
  });

  it("gives a new route, on the router's port, to a record without one when no port was kept", () => {
    const m = move({ targetRoute: { name: "lobby" } } as Partial<IServerMove>);
    expect(againOnTarget(m, null)).toEqual({
      set: { route: { name: "lobby" }, routeKey: `${TARGET}:lobby`, port: 25565 },
      unset: {},
    });
  });

  it("gives back the port it had there, and no route", () => {
    const m = move({ port: 30000, targetPort: 30002 });
    expect(againOnTarget(m, { route: { name: "survival" } } as IServer)).toEqual({
      set: { port: 30002 },
      unset: { route: 1, routeKey: 1 },
    });
  });

  it("takes the move's port for a going back begun before the port there was kept, and nothing without one", () => {
    expect(againOnTarget(move({ port: 30000 }), null)).toEqual({ set: { port: 30000 }, unset: { route: 1, routeKey: 1 } });
    expect(againOnTarget(move(), null)).toEqual({ set: {}, unset: { route: 1, routeKey: 1 } });
  });
});

describe("addressChange: what players typed before a move ended and type after it", () => {
  beforeEach(() => {
    hosts.domains = { [SOURCE]: "a.example.com", [TARGET]: "b.example.com" };
  });

  it("goes from the source to the target for a move", async () => {
    expect(await addressChange(move({ port: 30000 }), "there")).toEqual({
      before: "198.51.100.1:25570",
      after: "203.0.113.7:30000",
    });
    const routed = move({ previousRoute: { name: "survival" }, route: { name: "creative" } } as Partial<IServerMove>);
    expect(await addressChange(routed, "there")).toEqual({
      before: "survival.a.example.com",
      after: "creative.b.example.com",
    });
  });

  it("goes back from the name the server had on the target when going back began", async () => {
    const m = move({ port: 30000, targetRoute: { name: "lobby" }, targetPort: 25565 } as Partial<IServerMove>);
    expect(await addressChange(m, "back")).toEqual({ before: "lobby.b.example.com", after: "198.51.100.1:25570" });
  });

  it("goes back from the port the server had on the target when going back began", async () => {
    const m = move({ previousRoute: { name: "survival" }, port: 30000, targetPort: 30002 } as Partial<IServerMove>);
    expect(await addressChange(m, "back")).toEqual({ before: "203.0.113.7:30002", after: "survival.a.example.com" });
  });

  it("goes back from what the move gave it there when nothing was kept as going back began", async () => {
    expect(await addressChange(move({ port: 30000 }), "back")).toEqual({
      before: "203.0.113.7:30000",
      after: "198.51.100.1:25570",
    });
    const routed = move({ previousRoute: { name: "survival" }, route: { name: "survival" } } as Partial<IServerMove>);
    expect(await addressChange(routed, "back")).toEqual({
      before: "survival.b.example.com",
      after: "survival.a.example.com",
    });
  });
});

describe("movePreview: the move dialog's addresses before a move starts", () => {
  const USER = new mongoose.Types.ObjectId().toString();
  const SERVER = new mongoose.Types.ObjectId().toString();

  function record(fields: Partial<IServer> = {}) {
    return vi.spyOn(ServerModel, "findById").mockReturnValue({
      select: () => ({ lean: async () => ({ projectKey: "alpha", host: SOURCE, port: 25570, route: null, ...fields }) }),
    } as never);
  }

  beforeEach(() => {
    hosts.domains = { [SOURCE]: "a.example.com", [TARGET]: "b.example.com" };
  });

  it("refuses the host the server is on already (400 MOVE_SAME_HOST), after the project's check", async () => {
    record();
    await expect(movePreview(SERVER, SOURCE, USER)).rejects.toMatchObject({
      statusCode: 400,
      code: "MOVE_SAME_HOST",
      message: "The server is on that host already",
    });
    expect(assertProjectAdmin).toHaveBeenCalledWith("alpha", USER);
    expect(placementFor).not.toHaveBeenCalled();
    expect(hostRouting).not.toHaveBeenCalled();
  });

  it("refuses the panel's own machine for a server that is on it", async () => {
    record({ host: undefined });
    await expect(movePreview(SERVER, "local", USER)).rejects.toMatchObject({ statusCode: 400, code: "MOVE_SAME_HOST" });
  });

  it("shows nothing to one who may not move the server", async () => {
    record();
    vi.mocked(assertProjectAdmin).mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { statusCode: 403 }));
    await expect(movePreview(SERVER, TARGET, USER)).rejects.toMatchObject({ statusCode: 403 });
    expect(hostRouting).not.toHaveBeenCalled();
    expect(placementFor).not.toHaveBeenCalled();
  });

  it("finds no server for an id that is none (404), and asks nothing", async () => {
    const findById = vi.spyOn(ServerModel, "findById");
    await expect(movePreview("not-an-id", TARGET, USER)).rejects.toMatchObject({ statusCode: 404 });
    expect(findById).not.toHaveBeenCalled();
    expect(assertProjectAdmin).not.toHaveBeenCalled();
  });

  it("asks whether the target is open to the project, online or not", async () => {
    record();
    await movePreview(SERVER, TARGET, USER);
    expect(placementFor).toHaveBeenCalledWith("alpha", TARGET, { mustBeOnline: false });
  });

  it("gives a server of its own port its port, or the one asked for, on the target", async () => {
    record();
    expect(await movePreview(SERVER, TARGET, USER)).toEqual({
      address: { before: "198.51.100.1:25570", after: "203.0.113.7:25570" },
      target: { routing: "off", nameTaken: false },
    });
    expect((await movePreview(SERVER, TARGET, USER, { port: 30000 })).address.after).toBe("203.0.113.7:30000");
    expect(isRouteNameFree).not.toHaveBeenCalled();
  });

  it("gives a server reached by name its name, or the one asked for, on a host that routes", async () => {
    record({ route: { name: "survival" } } as Partial<IServer>);
    hosts.routing[TARGET] = "on";
    expect(await movePreview(SERVER, TARGET, USER)).toEqual({
      address: { before: "survival.a.example.com", after: "survival.b.example.com" },
      target: { routing: "on", nameTaken: false },
    });
    expect(isRouteNameFree).toHaveBeenCalledWith(TARGET, "survival", SERVER, "alpha");
    expect((await movePreview(SERVER, TARGET, USER, { name: "creative" })).address.after).toBe("creative.b.example.com");
  });

  it("says the name the server would have there is taken", async () => {
    record({ route: { name: "survival" } } as Partial<IServer>);
    hosts.routing[TARGET] = "on";
    hosts.nameFree = false;
    expect((await movePreview(SERVER, TARGET, USER)).target).toEqual({ routing: "on", nameTaken: true });
  });

  it("knows no address after for a server reached by name on a host that does not route, until a port is given", async () => {
    record({ route: { name: "survival" } } as Partial<IServer>);
    expect(await movePreview(SERVER, TARGET, USER)).toEqual({
      address: { before: "survival.a.example.com", after: null },
      target: { routing: "off", nameTaken: false },
    });
    expect((await movePreview(SERVER, TARGET, USER, { port: 30000 })).address).toEqual({
      before: "survival.a.example.com",
      after: "203.0.113.7:30000",
    });
  });

  it("refuses a name or a port that is none (400)", async () => {
    record();
    await expect(movePreview(SERVER, TARGET, USER, { port: 70000 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(movePreview(SERVER, TARGET, USER, { name: "-bad-" })).rejects.toMatchObject({
      statusCode: 400,
      code: "ROUTE_NAME_INVALID",
    });
    await expect(movePreview(SERVER, "nowhere", USER)).rejects.toMatchObject({ statusCode: 400, message: "Not a host" });
  });
});
