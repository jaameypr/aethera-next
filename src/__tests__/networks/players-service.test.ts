import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { HostError } from "@/host/errors";
import { EMPTY_NETWORK_STATE, type NetworkPlayerState, type NetworkServiceState, type NetworkState } from "@/lib/networks/state-types";
import type { NetworkAccess } from "@/lib/networks/network-access";
import { activeCloudnetNode, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// The players of a network (#62): who is online, a kick and a send. Each
// needs network.players, names a player of THIS network from its state and
// is in the network's log before it goes out.

const fake = vi.hoisted(() => ({ state: null as unknown, rest: vi.fn(), online: { value: true } }));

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
  return { ...real, isOnline: vi.fn(() => fake.online.value) };
});

setUpNetworkDb();

const ANNA = "069a79f4-44e9-4726-a5be-fca90e38aaf5";
const BERT = "11111111-2222-4333-8444-555555555555";

const player = (uniqueId: string, name: string, over: Partial<NetworkPlayerState> = {}): NetworkPlayerState => ({
  uniqueId,
  name,
  proxy: "Proxy-1",
  server: "Lobby-1",
  onlineSince: 1,
  ...over,
});
const server = (name: string, over: Partial<NetworkServiceState> = {}): NetworkServiceState => ({
  name,
  task: name.split("-")[0],
  uniqueId: `id-${name}`,
  kind: "server",
  static: false,
  nodeId: null,
  cloudnetNode: "Node-1",
  phase: "running",
  players: 0,
  maxPlayers: 20,
  motd: null,
  startedAt: 1,
  cpuPercent: null,
  memory: null,
  port: 30000,
  ...over,
});
const stateWith = (over: Partial<NetworkState> = {}): NetworkState => ({
  ...EMPTY_NETWORK_STATE,
  stale: false,
  bridge: true,
  readAt: 1,
  players: [player(ANNA, "Anna"), player(BERT, "Bert", { server: "Survival-1" })],
  services: [
    server("Lobby-1"),
    server("Survival-1"),
    server("Stopped-1", { phase: "stopped" }),
    server("Proxy-1", { kind: "proxy", task: "Proxy" }),
  ],
  ...over,
});

let service: typeof import("@/lib/networks/players.service");
let listNodesOfNetwork: typeof import("@/lib/networks/network-nodes").listNodesOfNetwork;
let assertWithinChangeLimit: typeof import("@/lib/networks/console.service").assertWithinChangeLimit;
let CONSOLE_COMMANDS_PER_MINUTE: number;
let resolveNetworkAccess: typeof import("@/lib/networks/network-access").resolveNetworkAccess;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let f: NetworkFixture;
let access: NetworkAccess;
let admin: string;

beforeAll(async () => {
  service = await import("@/lib/networks/players.service");
  ({ listNodesOfNetwork } = await import("@/lib/networks/network-nodes"));
  ({ assertWithinChangeLimit, CONSOLE_COMMANDS_PER_MINUTE } = await import("@/lib/networks/console.service"));
  ({ resolveNetworkAccess } = await import("@/lib/networks/network-access"));
  ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
});

beforeEach(async () => {
  vi.restoreAllMocks();
  fake.state = stateWith();
  fake.online.value = true;
  fake.rest.mockReset().mockResolvedValue({ status: 204, contentType: null, body: "" });
  f = await networkFixture();
  await activeCloudnetNode(f.id, "cn1");
  admin = f.users.manager;
  access = (await resolveNetworkAccess(f.key, admin))!;
});

const entries = async () =>
  (await ProjectLogModel.find({ action: { $in: ["NETWORK_PLAYER_KICKED", "NETWORK_PLAYER_SENT"] } }).sort({ _id: 1 }).lean()).map((l) => ({
    projectKey: l.projectKey,
    action: l.action,
    actor: String(l.actor),
    details: l.details as Record<string, unknown>,
  }));

async function failure(p: Promise<unknown>): Promise<{ statusCode?: number; code?: string; message: string }> {
  try {
    await p;
  } catch (err) {
    return err as Error & { statusCode?: number; code?: string };
  }
  throw new Error("Not refused");
}

describe("the list", () => {
  it("is the players of the state, the servers one can send to, and whether the user may act", async () => {
    const view = await service.playersView(access);
    expect(view.players?.map((p) => p.name)).toEqual(["Anna", "Bert"]);
    expect(view.servers).toEqual([
      { name: "Lobby-1", task: "Lobby" },
      { name: "Survival-1", task: "Survival" },
    ]);
    expect(view.canAct).toBe(true);
    const viewer = (await resolveNetworkAccess(f.key, f.users.viewer))!;
    expect((await service.playersView(viewer)).canAct).toBe(false);
  });

  it("passes on nothing but the five fields of a player: their IP address stays where CloudNet said it", async () => {
    fake.state = stateWith({ players: [{ ...player(ANNA, "Anna"), address: { host: "10.1.2.3", port: 1 }, ip: "10.1.2.3" } as NetworkPlayerState] });
    const view = await service.playersView(access);
    expect(Object.keys(view.players![0]).sort()).toEqual(["name", "onlineSince", "proxy", "server", "uniqueId"]);
    expect(JSON.stringify(view)).not.toContain("10.1.2.3");
  });

  it("says that without the Bridge there is no list, not an empty one", async () => {
    fake.state = stateWith({ bridge: false, players: null });
    const view = await service.playersView(access);
    expect(view).toMatchObject({ bridge: false, players: null });
  });

  it("says how many are online also where the list has an end before all of them", async () => {
    const proxy = server("Proxy-1", { kind: "proxy", task: "Proxy", players: 700 });
    fake.state = stateWith({ services: [proxy], playersCut: true });
    const view = await service.playersView(access);
    expect([view.players!.length, view.online]).toEqual([2, 700]);
    fake.state = stateWith({ services: [proxy] });
    expect((await service.playersView(access)).online).toBe(2);
  });

  it("offers no server whose node is gone from the cluster", async () => {
    const gone = { id: "n2", name: "cn2", connected: true, cloudnetAlive: false } as NetworkState["nodes"][number];
    fake.state = stateWith({ nodes: [gone], services: [server("Lobby-1"), server("Lobby-2", { nodeId: "n2" }), server("Lobby-3", { old: true })] });
    expect((await service.playersView(access)).servers.map((s) => s.name)).toEqual(["Lobby-1"]);
    expect(await failure(service.sendPlayer(access, admin, ANNA, "Lobby-3"))).toMatchObject({ code: "TARGET_UNAVAILABLE" });
  });

  it("holds up with 500 players", async () => {
    fake.state = stateWith({
      players: Array.from({ length: 500 }, (_, i) => player(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, `P${i}`)),
    });
    expect((await service.playersView(access)).players).toHaveLength(500);
  });
});

describe("a kick", () => {
  it("is logged first, with player and reason, and then sent to the Bridge", async () => {
    let loggedBefore = 0;
    fake.rest.mockImplementation(async () => {
      loggedBefore = (await entries()).length;
      return { status: 204, contentType: null, body: "" };
    });
    expect(await service.kickPlayer(access, admin, ANNA, "AFK for too long")).toEqual({ player: { id: ANNA, name: "Anna" }, outcome: "done" });
    expect(loggedBefore).toBe(1);
    expect(fake.rest).toHaveBeenCalledTimes(1);
    expect(fake.rest.mock.calls[0][1]).toEqual({
      method: "POST",
      path: `/api/v3/player/online/${ANNA}/kick`,
      query: {},
      body: { kickMessage: "AFK for too long" },
    });
    expect(await entries()).toEqual([
      {
        projectKey: `_network:${f.id}`,
        action: "NETWORK_PLAYER_KICKED",
        actor: admin,
        details: {
          networkId: f.id,
          networkKey: f.key,
          networkName: "Lobby net",
          playerId: ANNA,
          playerName: "Anna",
          reason: "AFK for too long",
          reasonGiven: true,
          outcome: "requested",
        },
      },
    ]);
  });

  it("gets a default text when no reason is given", async () => {
    for (const none of [undefined, null, "", "   "]) {
      fake.rest.mockClear();
      await service.kickPlayer(access, admin, ANNA, none);
      expect((fake.rest.mock.calls[0][1] as { body: unknown }).body).toEqual({ kickMessage: "You were removed from the network." });
    }
    expect((await entries()).every((e) => e.details.reasonGiven === false)).toBe(true);
  });

  it.each([
    ["colour codes", "\u00a7cRed"],
    ["ampersand codes", "&4Red"],
    ["a second command", "bye\n/op me"],
    ["a json component", '{"text":"x"}'],
    ["a tag", "<red>x"],
    ["a long text", "x".repeat(101)],
    ["no text", 7],
  ])("refuses a reason with %s: 400, nothing logged, nothing sent", async (_what, reason) => {
    const err = await failure(service.kickPlayer(access, admin, ANNA, reason));
    expect(err).toMatchObject({ statusCode: 400, code: "BAD_REASON" });
    expect(fake.rest).not.toHaveBeenCalled();
    expect(await entries()).toEqual([]);
  });

  it("is 404 for a player who is not online in this network, with nothing sent and nothing logged", async () => {
    for (const id of ["22222222-2222-4222-8222-222222222222", ANNA.toUpperCase().replace(ANNA.toUpperCase(), "FFFFFFFF-FFFF-4FFF-8FFF-FFFFFFFFFFFF")]) {
      expect(await failure(service.kickPlayer(access, admin, id, "x"))).toMatchObject({ statusCode: 404, code: "PLAYER_NOT_FOUND" });
    }
    expect(fake.rest).not.toHaveBeenCalled();
    expect(await entries()).toEqual([]);
  });

  it.each(["Anna", "../x", "", 5, null, `${ANNA}/kick`])("is 400 for a player id that is no UUID: %j", async (id) => {
    expect(await failure(service.kickPlayer(access, admin, id, "x"))).toMatchObject({ statusCode: 400, code: "BAD_PLAYER" });
    expect(fake.rest).not.toHaveBeenCalled();
  });

  it("takes an id in capitals, and sends it in lower case", async () => {
    await service.kickPlayer(access, admin, ANNA.toUpperCase(), "x");
    expect((fake.rest.mock.calls[0][1] as { path: string }).path).toBe(`/api/v3/player/online/${ANNA}/kick`);
  });

  it("is 409 NO_BRIDGE without the Bridge module", async () => {
    fake.state = stateWith({ bridge: false, players: null });
    expect(await failure(service.kickPlayer(access, admin, ANNA, "x"))).toMatchObject({ statusCode: 409, code: "NO_BRIDGE" });
    expect(await entries()).toEqual([]);
  });

  it("is a clear 404 when the player left meanwhile (CloudNet's answer), and the entry says it was not done", async () => {
    fake.rest.mockResolvedValue({
      status: 404,
      contentType: "application/problem+json",
      body: JSON.stringify({ type: "player-not-found", status: 404, title: "No player found" }),
    });
    expect(await failure(service.kickPlayer(access, admin, ANNA, "AFK for too long"))).toMatchObject({ statusCode: 404, code: "PLAYER_NOT_FOUND" });
    // What was typed stays in the entry, beside why it was not done.
    expect((await entries())[0].details).toMatchObject({ outcome: "refused", refusedFor: "gone", reason: "AFK for too long" });
  });

  it("takes a 404 with an empty body (a CloudNet without the Bridge) as NO_BRIDGE, not as a player who left", async () => {
    fake.rest.mockResolvedValue({ status: 404, contentType: null, body: "" });
    expect(await failure(service.kickPlayer(access, admin, ANNA, "x"))).toMatchObject({ statusCode: 409, code: "NO_BRIDGE" });
    expect((await entries())[0].details.outcome).toBe("refused");
  });

  it("marks the entry refused when CloudNet answers with an error, and tells CloudNet's words", async () => {
    fake.rest.mockResolvedValue({ status: 400, contentType: null, body: JSON.stringify({ title: "Malformed Kick Message" }) });
    expect(await failure(service.kickPlayer(access, admin, ANNA, "x"))).toMatchObject({ statusCode: 502, code: "CLOUDNET_ANSWER" });
    expect((await entries())[0].details).toMatchObject({ outcome: "refused", refusedFor: "node", reason: "x" });
  });

  it.each([
    ["no answer in time, as of a connection that is lost", new HostError("HOST_UNREACHABLE", "The node did not answer in time")],
    ["no answer of CloudNet's", new HostError("CLOUDNET_UNREACHABLE", "CloudNet's REST API cannot be reached")],
    ["anything else", new Error("odd")],
  ])("is neither done nor refused when its end is not known (%s), and goes to no other node", async (_what, error) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await activeCloudnetNode(f.id, "cn2");
    fake.rest.mockRejectedValue(error);
    expect(await service.kickPlayer(access, admin, ANNA, "AFK")).toEqual({ player: { id: ANNA, name: "Anna" }, outcome: "unknown" });
    expect(fake.rest).toHaveBeenCalledTimes(1);
    expect((await entries())[0].details).toMatchObject({ outcome: "unknown", reason: "AFK" });
    expect((await entries())[0].details).not.toHaveProperty("refusedFor");
  });

  it("goes to a node whose CloudNet is there, before one whose is not", async () => {
    const [first] = await listNodesOfNetwork(f.id);
    const second = await activeCloudnetNode(f.id, "cn2");
    const nodes = [first.id, second].map((id) => ({ id, name: id, connected: true, cloudnetAlive: id !== first.id }));
    fake.state = stateWith({ nodes: nodes as NetworkState["nodes"] });
    await service.kickPlayer(access, admin, ANNA, "x");
    expect(fake.rest.mock.calls.map(([id]) => id)).toEqual([second]);
  });

  it("is refused above so many in a minute, with nothing sent and no entry: 429", async () => {
    for (let i = 0; i < CONSOLE_COMMANDS_PER_MINUTE; i++) assertWithinChangeLimit(f.id, admin);
    expect(await failure(service.kickPlayer(access, admin, ANNA, "x"))).toMatchObject({ statusCode: 429, code: "ACTION_LIMIT" });
    expect(await failure(service.sendPlayer(access, admin, ANNA, "Lobby-1"))).toMatchObject({ statusCode: 429, code: "ACTION_LIMIT" });
    expect(fake.rest).not.toHaveBeenCalled();
    expect(await entries()).toEqual([]);
  });

  it("is 409 NODE_OFFLINE with no node connected: the entry says so", async () => {
    fake.online.value = false;
    expect(await failure(service.kickPlayer(access, admin, ANNA, "x"))).toMatchObject({ statusCode: 409, code: "NODE_OFFLINE" });
    expect(fake.rest).not.toHaveBeenCalled();
    expect((await entries())[0].details).toMatchObject({ outcome: "refused", refusedFor: "offline", reason: "x" });
  });

  it("looks at the right again right before it sends: a manager who was demoted sends nothing", async () => {
    const { NetworkModel } = await import("@/lib/db/models/network");
    await NetworkModel.updateOne({ _id: f.id, "members.role": "manager" }, { $set: { "members.$.role": "viewer" } });
    expect(await failure(service.kickPlayer(access, admin, ANNA, "x"))).toMatchObject({ statusCode: 403 });
    expect(fake.rest).not.toHaveBeenCalled();
    expect((await entries())[0].details).toMatchObject({ outcome: "refused", refusedFor: "access", reason: "x" });
  });

  it("logs a name that holds control characters as plain text", async () => {
    fake.state = stateWith({ players: [player(ANNA, "An\u001b[31mna\u0000")] });
    await service.kickPlayer(access, admin, ANNA, "x");
    expect((await entries())[0].details.playerName).toBe("Anna");
  });
});

describe("a send", () => {
  it("is logged with the player and the target, and sent with the target as the query", async () => {
    expect(await service.sendPlayer(access, admin, ANNA, "Survival-1")).toEqual({
      player: { id: ANNA, name: "Anna" },
      outcome: "done",
      target: "Survival-1",
    });
    expect(fake.rest.mock.calls[0][1]).toEqual({
      method: "POST",
      path: `/api/v3/player/online/${ANNA}/connectService`,
      query: { target: "Survival-1" },
    });
    expect(await entries()).toMatchObject([
      { action: "NETWORK_PLAYER_SENT", actor: admin, details: { playerName: "Anna", server: "Survival-1", task: "Survival", outcome: "requested" } },
    ]);
  });

  it.each([
    ["a server that is not in the network", "Other-1", 404, "TARGET_NOT_FOUND"],
    ["a proxy", "Proxy-1", 404, "TARGET_NOT_FOUND"],
    ["a service that is stopped", "Stopped-1", 409, "TARGET_UNAVAILABLE"],
    ["a name that is no name", "../x", 400, "BAD_TARGET"],
    ["a name with a second query", "Lobby-1&type=task", 400, "BAD_TARGET"],
    ["no name", 3, 400, "BAD_TARGET"],
  ])("refuses %s: nothing logged, nothing sent", async (_what, target, status, code) => {
    expect(await failure(service.sendPlayer(access, admin, ANNA, target))).toMatchObject({ statusCode: status, code });
    expect(fake.rest).not.toHaveBeenCalled();
    expect(await entries()).toEqual([]);
  });

  it("is 404 for a player who left, before and during", async () => {
    expect(await failure(service.sendPlayer(access, admin, "22222222-2222-4222-8222-222222222222", "Lobby-1"))).toMatchObject({
      statusCode: 404,
      code: "PLAYER_NOT_FOUND",
    });
    fake.rest.mockResolvedValue({ status: 404, contentType: null, body: "{}" });
    expect(await failure(service.sendPlayer(access, admin, ANNA, "Lobby-1"))).toMatchObject({ statusCode: 404, code: "PLAYER_NOT_FOUND" });
    expect((await entries())[0].details).toMatchObject({ outcome: "refused", refusedFor: "gone" });
  });

  it("is 409 NO_BRIDGE without the Bridge module", async () => {
    fake.state = stateWith({ bridge: false, players: null });
    expect(await failure(service.sendPlayer(access, admin, ANNA, "Lobby-1"))).toMatchObject({ code: "NO_BRIDGE" });
  });
});
