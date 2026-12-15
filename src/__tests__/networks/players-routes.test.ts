import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { EMPTY_NETWORK_STATE, type NetworkState } from "@/lib/networks/state-types";
import { activeCloudnetNode, callRoute, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// The routes of the Players tab (#62): the list is for every member, a kick
// and a send for network.players only, whatever the user's global rights.

const fake = vi.hoisted(() => ({ state: null as unknown, rest: vi.fn() }));

vi.mock("@/lib/networks/network-state", () => ({
  getNetworkState: vi.fn(async () => fake.state),
  watchNetworkState: vi.fn(() => () => {}),
  serviceOf: vi.fn(async () => null),
}));
vi.mock("@/lib/nodes/cloudnet.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/cloudnet.service")>();
  return { ...real, cloudnetRest: fake.rest };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return { ...real, isOnline: vi.fn(() => true) };
});

setUpNetworkDb();

const ANNA = "069a79f4-44e9-4726-a5be-fca90e38aaf5";
const state: NetworkState = {
  ...EMPTY_NETWORK_STATE,
  stale: false,
  bridge: true,
  readAt: 1,
  players: [{ uniqueId: ANNA, name: "<b>Anna</b>", proxy: "Proxy-1", server: "Lobby-1", onlineSince: 1 }],
  services: [
    {
      name: "Lobby-1", task: "Lobby", uniqueId: "x", kind: "server", static: false, nodeId: null, cloudnetNode: "Node-1",
      phase: "running", players: 1, maxPlayers: 20, motd: null, startedAt: 1, cpuPercent: null, memory: null, port: 1,
    },
  ],
};

let list: typeof import("@/app/api/networks/[key]/players/route").GET;
let kick: typeof import("@/app/api/networks/[key]/players/[playerId]/kick/route").POST;
let send: typeof import("@/app/api/networks/[key]/players/[playerId]/send/route").POST;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let f: NetworkFixture;

beforeAll(async () => {
  ({ GET: list } = await import("@/app/api/networks/[key]/players/route"));
  ({ POST: kick } = await import("@/app/api/networks/[key]/players/[playerId]/kick/route"));
  ({ POST: send } = await import("@/app/api/networks/[key]/players/[playerId]/send/route"));
  ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
});

beforeEach(async () => {
  fake.state = state;
  fake.rest.mockReset().mockResolvedValue({ status: 204, contentType: null, body: "" });
  f = await networkFixture();
  await activeCloudnetNode(f.id, "cn1");
});

const get = (user: string | null, key = f.key) =>
  callRoute(list, { method: "GET", user, params: { key }, url: `/api/networks/${key}/players` });
const kicks = (user: string | null, body: unknown = { reason: "AFK" }, id = ANNA, key = f.key) =>
  callRoute(kick, { method: "POST", user, params: { key, playerId: id }, body, url: `/api/networks/${key}/players/${id}/kick` });
const sends = (user: string | null, body: unknown = { target: "Lobby-1" }, id = ANNA, key = f.key) =>
  callRoute(send, { method: "POST", user, params: { key, playerId: id }, body, url: `/api/networks/${key}/players/${id}/send` });
const entries = () => ProjectLogModel.countDocuments({ action: { $in: ["NETWORK_PLAYER_KICKED", "NETWORK_PLAYER_SENT"] } });

describe("the list", () => {
  it("is for every member, and tells a viewer that they cannot act", async () => {
    for (const [user, canAct] of [
      [f.users.viewer, false],
      [f.users.manager, true],
      [f.users.admin, true],
      [f.users.owner, true],
    ] as const) {
      const res = await get(user);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await res.json();
      expect(body.canAct).toBe(canAct);
      // The name is data: whatever it holds is kept as it is, for the page to show as text.
      expect(body.players[0].name).toBe("<b>Anna</b>");
    }
  });

  it("is 404 for who is not in the network (a global admin too), 401 without a session", async () => {
    expect((await get(f.users.outsider)).status).toBe(404);
    expect((await get(f.users.superadmin)).status).toBe(404);
    expect((await get(null)).status).toBe(401);
  });
});

describe("a kick and a send", () => {
  it("are refused to a viewer (403), and to who is not in the network (404): nothing sent, nothing logged", async () => {
    for (const call of [kicks, sends]) {
      expect((await call(f.users.viewer)).status).toBe(403);
      expect((await call(f.users.outsider)).status).toBe(404);
      expect((await call(f.users.superadmin)).status).toBe(404);
      expect((await call(null)).status).toBe(401);
    }
    expect(fake.rest).not.toHaveBeenCalled();
    expect(await entries()).toBe(0);
  });

  it("are done for a manager, an admin and the owner, each logged", async () => {
    for (const user of [f.users.manager, f.users.admin, f.users.owner]) {
      expect((await kicks(user)).status).toBe(200);
      expect((await sends(user)).status).toBe(200);
    }
    expect(await entries()).toBe(6);
  });

  it("say what went wrong in a code: a player who left, a bad reason, a bad target, a body that is no object", async () => {
    const gone = await kicks(f.users.manager, { reason: "x" }, "22222222-2222-4222-8222-222222222222");
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ code: "PLAYER_NOT_FOUND" });
    expect(await (await kicks(f.users.manager, { reason: "\u00a7cx" })).json()).toMatchObject({ code: "BAD_REASON" });
    expect(await (await sends(f.users.manager, { target: "Nope-1" })).json()).toMatchObject({ code: "TARGET_NOT_FOUND" });
    expect((await kicks(f.users.manager, "[1]")).status).toBe(400);
    expect((await sends(f.users.manager, "nonsense")).status).toBe(400);
    expect(await entries()).toBe(0);
  });
});
