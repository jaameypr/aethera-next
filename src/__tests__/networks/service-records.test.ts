import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { activeCloudnetNode, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";
import { lobby, stateWith, survival, task } from "./service-fixture";
import { networkPermissionsOf } from "@/lib/networks/permissions";
import type { NetworkState } from "@/lib/networks/state-types";

// The record of a static service, made the first time it is seen, and the
// list of services made of the state and these records. A rotating service
// is never stored.

const states = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/networks/network-state", () => ({
  getNetworkState: async (id: string) => states.get(id),
  serviceOf: async (id: string, name: string) => {
    const state = states.get(id) as NetworkState | undefined;
    const service = state?.services.find((s) => s.name === name);
    // As the real one: while nobody can say which services there are, it throws.
    if (!service && state?.stale) throw new Error("nobody can say");
    return service ? { service, nodeId: service.nodeId ?? "" } : null;
  },
}));

setUpNetworkDb();

let records: typeof import("@/lib/networks/service-records");
let view: typeof import("@/lib/networks/service-view");
let NetworkServiceModel: typeof import("@/lib/db/models/network-service").NetworkServiceModel;
let f: NetworkFixture;
let node: string;

beforeAll(async () => {
  records = await import("@/lib/networks/service-records");
  view = await import("@/lib/networks/service-view");
  ({ NetworkServiceModel } = await import("@/lib/db/models/network-service"));
  await NetworkServiceModel.syncIndexes();
});
beforeEach(async () => {
  await NetworkServiceModel.deleteMany({});
  states.clear();
  f = await networkFixture();
  node = await activeCloudnetNode(f.id, "cn1");
  states.set(f.id, stateWith(node));
});

/** The network for a member who holds everything there. */
const of = (id: string) => ({ id, permissions: networkPermissionsOf("owner") });

/** What each read of the state does with the services it found. */
const noted = (id = f.id) => records.rememberStaticServices(id, (states.get(id) as NetworkState).services);

const stored = async () => (await NetworkServiceModel.find().sort({ name: 1 }).lean()).map((d) => d.name);

describe("the record of a service", () => {
  it("is made the first time a static one is asked for, and is the same one after", async () => {
    const first = await records.networkServiceRecord(f.id, "Survival-1");
    expect(first).toMatchObject({ networkId: f.id, name: "Survival-1", task: "Survival", nodeId: node });
    expect(Math.abs(Date.now() - Date.parse(first!.firstSeenAt))).toBeLessThan(60_000);
    expect(await records.networkServiceRecord(f.id, "Survival-1")).toEqual(first);
    expect(await stored()).toEqual(["Survival-1"]);
  });

  it("is never made for a rotating one, nor for a name that is none or not here", async () => {
    for (const name of ["Lobby-1", "Proxy-1", "Survival-2", "../1", ""]) {
      expect(await records.networkServiceRecord(f.id, name)).toBeNull();
    }
    await noted();
    expect(await stored()).toEqual(["Survival-1"]);
  });

  it("is never made for a name that is not one of its task", async () => {
    await records.rememberStaticServices(f.id, [
      survival(node, { name: "Evil-1", task: "Survival" }),
      survival(node, { name: "Survival-1-2", task: "Survival" }),
      survival(node, { name: "Survival-", task: "Survival" }),
      survival(node, { name: "Survival-2" }),
    ]);
    expect(await stored()).toEqual(["Survival-2"]);
  });

  it("is not made, nor written again, by whoever looks at the services", async () => {
    await view.listNetworkServices(of(f.id));
    await view.networkServiceView(of(f.id), "Survival-1");
    expect(await stored()).toEqual([]);
    await noted();
    const write = vi.spyOn(NetworkServiceModel, "bulkWrite");
    for (let i = 0; i < 3; i++) await noted();
    await view.listNetworkServices(of(f.id));
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  });

  it("is one of at most SERVICE_RECORDS_MAX in a network, whatever its CloudNet says, with one line in the log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { SERVICE_RECORDS_MAX } = await import("@/lib/networks/service-memory");
    // As a plugin could: other names at every read.
    const said = (from: number) => Array.from({ length: 700 }, (_, i) => survival(node, { name: `Survival-${from + i}` }));
    for (const from of [1, 701, 1401, 2101]) await records.rememberStaticServices(f.id, said(from));
    expect(await NetworkServiceModel.countDocuments({ network: f.id })).toBe(SERVICE_RECORDS_MAX);
    expect(warn).toHaveBeenCalledTimes(1);
    // Those it has are noted all the same; another network has room of its own.
    const other = await networkFixture();
    const second = await activeCloudnetNode(other.id, "cn2");
    expect((await records.rememberStaticServices(f.id, [survival(second, { name: "Survival-1" })])).find((r) => r.name === "Survival-1")).toMatchObject({ nodeId: second });
    expect(await records.rememberStaticServices(other.id, said(1))).toHaveLength(700);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("belongs to one network: another does not get it, and has its own of the same name", async () => {
    const other = await networkFixture();
    states.set(other.id, stateWith(null, { services: [] }));
    const mine = await records.networkServiceRecord(f.id, "Survival-1");
    expect(await records.networkServiceRecord(other.id, "Survival-1")).toBeNull();
    states.set(other.id, stateWith(null));
    const theirs = await records.networkServiceRecord(other.id, "Survival-1");
    expect(theirs?.id).not.toBe(mine?.id);
    expect(await records.networkServiceRecord("nope", "Survival-1")).toBeNull();
  });

  it("is one per network and name, whoever sees it first", async () => {
    const all = await Promise.all(Array.from({ length: 8 }, () => records.networkServiceRecord(f.id, "Survival-1")));
    expect(new Set(all.map((r) => r?.id)).size).toBe(1);
    await expect(NetworkServiceModel.create({ network: f.id, name: "Survival-1", task: "x" })).rejects.toMatchObject({ code: 11000 });
  });

  it("stays when CloudNet lets go of the service, and notes the node it is on next", async () => {
    const first = await records.networkServiceRecord(f.id, "Survival-1");
    states.set(f.id, stateWith(node, { services: [] }));
    expect(await records.networkServiceRecord(f.id, "Survival-1")).toEqual(first);
    const second = await activeCloudnetNode((await networkFixture()).id, "cn2");
    await records.rememberStaticServices(f.id, [survival(second)]);
    expect(await records.networkServiceRecord(f.id, "Survival-1")).toEqual({ ...first, nodeId: second });
    // Not known now is no news.
    await records.rememberStaticServices(f.id, [survival(null)]);
    expect((await records.networkServiceRecord(f.id, "Survival-1"))?.nodeId).toBe(second);
  });
});

describe("the list of services", () => {
  const names = async () => (await view.listNetworkServices(of(f.id))).services.map((s) => [s.name, s.listed, s.phase]);

  it("has every service with its game mode, node, state and players", async () => {
    const { services, ...rest } = await view.listNetworkServices(of(f.id));
    expect(rest).toEqual({ readAt: 1_765_000_000_000, stale: false, problem: null, bridge: true });
    expect(services.map((s) => [s.name, s.task, s.node, s.phase, s.players, s.minServices])).toEqual([
      ["Lobby-1", "Lobby", { id: node, name: "cn1", connected: true }, "running", 3, 1],
      ["Proxy-1", "Proxy", { id: node, name: "cn1", connected: true }, "running", 3, 1],
      ["Survival-1", "Survival", { id: node, name: "cn1", connected: true }, "running", 3, 0],
    ]);
  });

  it("sorts by name, and by number", async () => {
    states.set(f.id, stateWith(node, { services: [lobby(node, { name: "Lobby-10" }), lobby(node, { name: "Lobby-2" })] }));
    expect((await names()).map(([name]) => name)).toEqual(["Lobby-2", "Lobby-10"]);
  });

  it("keeps a static one that CloudNet let go of, as stopped, on the node it was on; a rotating one is gone", async () => {
    await noted();
    states.set(f.id, stateWith(node, { services: [] }));
    expect(await names()).toEqual([["Survival-1", false, "stopped"]]);
    expect((await view.listNetworkServices(of(f.id))).services[0]).toMatchObject({ uniqueId: null, players: null, node: { id: node } });
  });

  it("drops one whose game mode is gone or rotates now, but keeps its record", async () => {
    await noted();
    for (const tasks of [[], [task("Survival")]]) {
      states.set(f.id, stateWith(node, { services: [], tasks }));
      expect(await names()).toEqual([]);
    }
    expect(await stored()).toEqual(["Survival-1"]);
  });

  it("says nothing of the state of one while CloudNet was not read yet", async () => {
    await noted();
    states.set(f.id, stateWith(null, { readAt: null, stale: true, services: [], tasks: [] }));
    expect(await names()).toEqual([["Survival-1", false, null]]);
    expect((await view.networkServiceView(of(f.id), "Survival-1")).service).toMatchObject({ phase: null, next: null });
    expect(await view.networkServiceView(of(f.id), "Lobby-1")).toMatchObject({ readAt: null, stale: true, service: null });
    // The node by the panel's own record of it, which the empty state does not have.
    expect((await view.listNetworkServices(of(f.id))).services[0].node).toMatchObject({ id: node, name: "cn1" });
  });

  it("has the remembered ones of this network only", async () => {
    const other = await networkFixture();
    states.set(other.id, stateWith(null, { services: [] }));
    await noted();
    expect((await view.listNetworkServices(of(other.id))).services).toEqual([]);
  });

  it("goes through the state's services and tasks as often for many remembered ones as for one", async () => {
    const looks = async (remembered: number) => {
      await records.rememberStaticServices(f.id, Array.from({ length: remembered }, (_, i) => survival(node, { name: `Survival-${i + 10}` })));
      const state = stateWith(node);
      let count = 0;
      const counted = { ...state };
      for (const part of ["services", "tasks"] as const) {
        Object.defineProperty(counted, part, { get: () => (count++, state[part]) });
      }
      states.set(f.id, counted);
      expect((await view.listNetworkServices(of(f.id))).services).toHaveLength(3 + remembered);
      return count;
    };
    const one = await looks(1);
    expect(await looks(200)).toBe(one);
  });
});

describe("what a start of one that is not listed would make", () => {
  const next = async () => (await view.networkServiceView(of(f.id), "Survival-2")).service?.next;

  it("is the lowest number that is free, whatever was asked for", async () => {
    const two = survival(node, { name: "Survival-2", uniqueId: "u2" });
    await records.rememberStaticServices(f.id, [two]);
    states.set(f.id, stateWith(node, { services: [lobby(node)] }));
    expect(await next()).toBe("Survival-1");
    states.set(f.id, stateWith(node));
    expect(await next()).toBe("Survival-2");
    states.set(f.id, stateWith(node, { services: [survival(node), survival(node, { name: "Survival-3" })] }));
    expect(await next()).toBe("Survival-2");
    // A name that does not tell its number: then nobody knows.
    states.set(f.id, stateWith(node, { services: [survival(node, { name: "Survivalx", task: "Survival" })] }));
    expect(await next()).toBeNull();
  });
});

describe("one service", () => {
  it("is as the list has it, or none", async () => {
    expect((await view.networkServiceView(of(f.id), "Lobby-1")).service).toMatchObject({ name: "Lobby-1", static: false, listed: true });
    states.set(f.id, stateWith(node, { services: [] }));
    expect((await view.networkServiceView(of(f.id), "Lobby-1")).service).toBeNull();
    expect((await view.networkServiceView(of(f.id), "Survival-1")).service).toBeNull();
  });

  it("stays when CloudNet lets go of it, once it was noted", async () => {
    await noted();
    states.set(f.id, stateWith(node, { services: [] }));
    expect((await view.networkServiceView(of(f.id), "Survival-1")).service).toMatchObject({ listed: false, phase: "stopped", static: true });
  });
});
