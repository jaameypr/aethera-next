import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { generateKeyPair, signBytes } from "@/host/protocol/keys";
import { sha256Hex } from "@/host/protocol/codec";
import { statement, type LocalClaim } from "@/host/protocol/messages";
import { GatewayError } from "@/lib/nodes/limits";
import { nodeMaker } from "./maker";

// The one CloudNet node on the panel's own machine (#64): given out at the
// enrollment to who proves to be there, once, and only with ports no server
// of that machine has. Nothing a runner merely says counts.

/** What the panel's Docker says: its id, and the (nonce, token) pairs it holds a proof of. */
const machine = vi.hoisted(() => ({ engine: "engine-one" as string | null, proofs: new Set<string>(), asked: 0 }));
vi.mock("@/lib/hosts", async (original) => ({
  ...(await original<typeof import("@/lib/hosts")>()),
  panelEngineId: async () => machine.engine,
  isPanelMachine: async (nonce: string, token: string) => {
    machine.asked += 1;
    return machine.proofs.has(`${nonce} ${token}`);
  },
}));

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let local: typeof import("@/lib/nodes/local-node");
let ports: typeof import("@/lib/services/port-check.service");
let reservations: typeof import("@/lib/services/port-reservations");
let folders: typeof import("@/lib/services/server-folders.service");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let InstallTokenModel: typeof import("@/lib/db/models/install-token").InstallTokenModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let SystemSettingsModel: typeof import("@/lib/db/models/system-settings").SystemSettingsModel;

const admin = new mongoose.Types.ObjectId().toString();
const CLAIM: Omit<LocalClaim, "nonce"> = { proxyPort: 44950, servicePorts: [44955, 45954], memoryMaxMb: 4096 };

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  nodes = await import("@/lib/nodes/node.service");
  local = await import("@/lib/nodes/local-node");
  ports = await import("@/lib/services/port-check.service");
  reservations = await import("@/lib/services/port-reservations");
  folders = await import("@/lib/services/server-folders.service");
  ({ NodeModel } = await import("@/lib/db/models/node"));
  ({ NetworkModel } = await import("@/lib/db/models/network"));
  ({ InstallTokenModel } = await import("@/lib/db/models/install-token"));
  ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
  ({ ServerModel } = await import("@/lib/db/models/server"));
  ({ UserModel } = await import("@/lib/db/models/user"));
  ({ SystemSettingsModel } = await import("@/lib/db/models/system-settings"));
  await NodeModel.syncIndexes();
  await ServerModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  machine.engine = "engine-one";
  machine.proofs.clear();
  machine.asked = 0;
  for (const model of [NodeModel, NetworkModel, InstallTokenModel, ProjectLogModel, ServerModel, UserModel, SystemSettingsModel]) {
    await (model as mongoose.Model<any>).deleteMany({});
  }
  await UserModel.create({
    _id: admin,
    username: "admin",
    email: "admin@test.com",
    passwordHash: "x",
    roles: [],
    permissions: [{ name: "nodes.manage", allow: true }],
  });
});

let count = 0;
/** A pending CloudNet node in a network of its own, with its token. */
async function waiting() {
  const { createNetwork } = await import("@/lib/networks/network.service");
  const n = ++count;
  const network = await createNetwork(`Net ${n}`, `net-${n}`, await nodeMaker(admin));
  return nodes.addNode(`lobby-${n}`, admin, { role: "cloudnet", network: { id: network.id } });
}

function body(token: string, claim?: LocalClaim, key = generateKeyPair()) {
  return {
    token,
    publicKey: key.publicKey,
    proof: signBytes(key.privateKeyPem, statement("enroll", sha256Hex(token), key.publicKey)),
    runnerVersion: "1.4.0",
    role: "cloudnet",
    ...(claim ? { local: claim } : {}),
  };
}

let nonces = 0;
/** A claim whose proof is in the panel's Docker. */
function proven(token: string, change: Partial<LocalClaim> = {}): LocalClaim {
  const nonce = `${String(nonces++).padStart(42, "x")}A`;
  machine.proofs.add(`${nonce} ${token}`);
  return { nonce, ...CLAIM, ...change };
}

const tryEnroll = (token: string, claim?: LocalClaim) =>
  nodes.enrollRunner(body(token, claim)).then(
    (enrolled) => ({ enrolled, refused: null }),
    (err: unknown) => {
      if (!(err instanceof GatewayError)) throw err;
      return { enrolled: null, refused: { status: err.status, message: err.message } };
    },
  );

const refusals = async () =>
  (await ProjectLogModel.find({ action: "NODE_ENROLL_REFUSED" }).sort({ _id: 1 }).lean()).map((l) => l.details as Record<string, unknown>);

let servers = 0;
function server(fields: Record<string, unknown>) {
  const n = ++servers;
  const doc = {
    name: `s${n}`,
    identifier: `s${n}`,
    projectKey: "demo",
    port: 25570,
    status: "stopped" as const,
    runtime: "minecraft" as const,
    image: "itzg/minecraft-server",
    tag: "stable",
    memory: 1024,
    folderKey: `folder-${n}`,
    ...fields,
  };
  return ServerModel.create(doc);
}

describe("enrolling on the panel's machine", () => {
  it("marks the node with the panel's Docker, its ports and its memory, and says so in the log", async () => {
    const added = await waiting();
    const { enrolled } = await tryEnroll(added.token, proven(added.token));
    expect(enrolled?.nodeId).toBe(added.nodeId);
    const node = await NodeModel.findById(added.nodeId).lean();
    expect(node?.local).toMatchObject({ engine: "engine-one", hosts: ["local"], proxyPort: 44950, memoryMaxMb: 4096 });
    expect(node?.local?.servicePorts).toEqual([44955, 45954]);
    expect(await local.localNode()).toEqual({
      id: added.nodeId,
      live: true,
      name: added.nodeName,
      networkId: node?.network?.toString(),
      hosts: ["local"],
      ...CLAIM,
    });
    const log = await ProjectLogModel.findOne({ action: "NODE_ADDED" }).lean();
    expect(log?.details).toMatchObject({
      nodeRole: "cloudnet",
      local: true,
      proxyPort: 44950,
      servicePorts: [44955, 45954],
      memoryMaxMb: 4096,
    });
  });

  it("does not mark a runner that claims nothing, and its log is the one of before", async () => {
    const added = await waiting();
    await tryEnroll(added.token);
    expect((await NodeModel.findById(added.nodeId).lean())?.local).toBeUndefined();
    expect(await local.localNode()).toBeNull();
    expect(machine.asked).toBe(0);
    const log = await ProjectLogModel.findOne({ action: "NODE_ADDED" }).lean();
    expect(Object.keys(log?.details as object).sort()).toEqual(
      ["keyFingerprint", "networkId", "nodeId", "nodeName", "nodeRole", "runnerVersion"].sort(),
    );
  });

  it("a claim without the proof is refused and logged, and the token stays good", async () => {
    const added = await waiting();
    const other = await waiting();
    // No proof, and the proof of another token.
    const foreign = proven(other.token);
    for (const claim of [{ nonce: "A".repeat(43), ...CLAIM }, foreign]) {
      const { refused } = await tryEnroll(added.token, claim);
      expect(refused?.status).toBe(403);
      expect(refused?.message).toContain("not the machine it runs on");
    }
    expect((await refusals()).map((r) => r.reason)).toEqual(["local-proof", "local-proof"]);
    expect(await NodeModel.countDocuments({ state: "active" })).toBe(0);
    // The same token then enrolls, unmarked.
    expect((await tryEnroll(added.token)).enrolled).not.toBeNull();
    expect((await NodeModel.findById(added.nodeId).lean())?.local).toBeUndefined();
  });

  it("is refused while the panel cannot tell its own Docker", async () => {
    const added = await waiting();
    machine.engine = null;
    expect((await tryEnroll(added.token, proven(added.token))).refused?.message).toContain("not the machine");
  });

  it("no unknown caller makes the panel ask Docker", async () => {
    const stranger = "A".repeat(43);
    expect((await tryEnroll(stranger, proven(stranger))).refused).toEqual({ status: 403, message: "Enrollment refused" });
    const added = await waiting();
    const used = proven(added.token);
    await tryEnroll(added.token);
    expect((await tryEnroll(added.token, used)).refused).toEqual({ status: 403, message: "Enrollment refused" });
    // A bad signature under a good token.
    const third = await waiting();
    const broken = { ...body(third.token, proven(third.token)), proof: body(third.token).proof };
    await expect(nodes.enrollRunner(broken)).rejects.toThrow("Enrollment refused");
    expect(machine.asked).toBe(0);
    expect((await refusals()).map((r) => r.reason)).toEqual(["used", "proof"]);
  });

  it("a servers runner there is named by its node, and only by one the panel has", async () => {
    const { nodeId: beside } = await nodes.addNode("worker-1", admin);
    const added = await waiting();
    const pending = await tryEnroll(added.token, proven(added.token, { serversNode: beside }));
    expect(pending.refused?.status).toBe(403);
    await NodeModel.updateOne({ _id: beside }, { $set: { state: "active" } });
    const cloudnetId = (await waiting()).nodeId;
    for (const serversNode of ["f".repeat(24), cloudnetId]) {
      expect((await tryEnroll(added.token, proven(added.token, { serversNode }))).refused?.status).toBe(403);
    }
    expect((await tryEnroll(added.token, proven(added.token, { serversNode: beside }))).enrolled).not.toBeNull();
    expect((await local.localNode())?.hosts).toEqual(["local", beside]);
  });
});

describe("one place", () => {
  it("two enrollments at once on the panel's machine: one node is local, the other is refused", async () => {
    for (let round = 0; round < 20; round++) {
      await NodeModel.deleteMany({});
      const [a, b] = [await waiting(), await waiting()];
      const results = await Promise.all([a, b].map((one) => tryEnroll(one.token, proven(one.token))));
      expect(results.filter((r) => r.enrolled)).toHaveLength(1);
      expect(results.find((r) => r.refused)?.refused).toEqual({
        status: 403,
        message: "This panel has a CloudNet node on its machine already",
      });
      expect(await NodeModel.countDocuments({ state: "active" })).toBe(1);
    }
    expect((await refusals()).every((r) => r.reason === "local-taken")).toBe(true);
  }, 60_000);

  it("the database alone keeps it at one, where the check does not see the other", async () => {
    const [a, b] = [await waiting(), await waiting()];
    await tryEnroll(a.token, proven(a.token));
    // As when another panel process gave the place out after the look.
    const blind = vi.spyOn(NodeModel, "exists").mockResolvedValue(null as never);
    try {
      expect((await tryEnroll(b.token, proven(b.token))).refused?.message).toContain("already");
    } finally {
      blind.mockRestore();
    }
    expect((await NodeModel.findById(b.nodeId).lean())?.state).toBe("pending");
    expect((await refusals()).map((r) => r.reason)).toEqual(["local-taken"]);
  });

  it("a refused second node keeps its token, and becomes an ordinary one without the claim", async () => {
    const [a, b] = [await waiting(), await waiting()];
    await tryEnroll(a.token, proven(a.token));
    expect((await tryEnroll(b.token, proven(b.token))).refused?.status).toBe(403);
    expect((await tryEnroll(b.token)).enrolled?.nodeId).toBe(b.nodeId);
    expect((await local.localNode())?.id).toBe(a.nodeId);
  });

  it("a revoked node keeps its ports until it is removed: CloudNet runs on there till someone uninstalls it", async () => {
    const added = await waiting();
    expect((await tryEnroll(added.token, proven(added.token))).enrolled).not.toBeNull();
    expect(await local.localNode()).toMatchObject({ id: added.nodeId, live: true });
    await nodes.revokeNode(added.nodeId, admin);
    expect(await local.localNode()).toMatchObject({ id: added.nodeId, live: false });
    const taken = () => ports.findPortUse({ ports: [44960], quick: true });
    expect(await taken()).toEqual({ port: 44960, protocol: "tcp", by: "cloudnet" });
    // It is the panel's router's no more.
    await NetworkModel.updateOne({ key: `net-${count}` }, { $set: { localRoute: { name: "lobby", proxyProtocol: false } } });
    expect(await local.localNodeRoute()).toBeNull();

    // An install there shows that the old one is gone from the machine: the new one counts.
    const next = await waiting();
    expect((await tryEnroll(next.token, proven(next.token, { proxyPort: 44951 }))).enrolled).not.toBeNull();
    expect(await local.localNode()).toMatchObject({ id: next.nodeId, live: true, proxyPort: 44951 });

    for (const { nodeId } of [next, added]) await nodes.removeNode(nodeId, admin, { leaveData: false });
    expect(await local.localNode()).toBeNull();
    expect(await taken()).toBeNull();
  });

  it("the panel moved: the old node is an ordinary one, and the new machine's place is free", async () => {
    const old = await waiting();
    await tryEnroll(old.token, proven(old.token));
    machine.engine = "engine-two";
    expect(await local.localNode()).toBeNull();
    const fresh = await waiting();
    expect((await tryEnroll(fresh.token, proven(fresh.token))).enrolled).not.toBeNull();
    expect((await local.localNode())?.id).toBe(fresh.nodeId);
    // Back again: the first one is local, with no one's help.
    machine.engine = "engine-one";
    expect((await local.localNode())?.id).toBe(old.nodeId);
    // Docker does not say: the newest mark counts, so its ports stay kept.
    machine.engine = null;
    expect((await local.localNode())?.id).toBe(fresh.nodeId);
  });
});

describe("the node in the panel's lists", () => {
  it("is marked with what it may use there, a remote one and one the panel moved away from are not", async () => {
    const [here, remote] = [await waiting(), await waiting()];
    await tryEnroll(here.token, proven(here.token));
    await tryEnroll(remote.token);
    const marks = async () => Object.fromEntries((await nodes.listNodes()).map((n) => [n.id, n.local]));
    expect(await marks()).toEqual({ [here.nodeId]: CLAIM, [remote.nodeId]: null });
    machine.engine = "engine-two";
    expect(await marks()).toEqual({ [here.nodeId]: null, [remote.nodeId]: null });
  });
});

describe("the ports of the servers there", () => {
  const CN = { proxyPort: CLAIM.proxyPort, servicePorts: CLAIM.servicePorts };

  it("a stopped server's port is refused by its number, and the token stays good", async () => {
    const one = await server({ port: 44960 });
    const added = await waiting();
    const { refused } = await tryEnroll(added.token, proven(added.token));
    expect(refused).toEqual({
      status: 403,
      message: "Port 44960 is a server's or a module's on this machine: give CloudNet other ports (--service-ports)",
    });
    expect((await refusals())[0]).toMatchObject({ reason: "local-ports", port: 44960 });
    await ServerModel.deleteOne({ _id: one._id });
    await server({ port: 44950 });
    expect((await tryEnroll(added.token, proven(added.token))).refused?.message).toContain("(--proxy-port)");
    expect((await tryEnroll(added.token, proven(added.token, { proxyPort: 44951 }))).enrolled).not.toBeNull();
  });

  it.each([
    ["a game port", { port: 44955 }, { port: 44955, protocol: "tcp" }],
    ["an RCON port", { rconPort: 45954 }, { port: 45954, protocol: "tcp" }],
    ["a port it holds without having it in its settings", { portKeys: ["local:45000/tcp"] }, { port: 45000, protocol: "tcp" }],
    ["a port over udp", { portKeys: ["local:45000/udp"] }, { port: 45000, protocol: "udp" }],
    ["WireGuard's over udp", { portKeys: ["local:51820/udp"] }, { port: 51820, protocol: "udp" }],
    ["CloudNet's own REST port", { port: 2812 }, { port: 2812, protocol: "tcp" }],
    ["the unused port of a routed server", { port: 44960, route: { name: "one" } }, null],
    ["the proxy's port over udp", { portKeys: ["local:44950/udp"] }, null],
    ["a port next to the range", { port: 45955 }, null],
    ["another host's", { port: 44960, host: "a".repeat(24) }, null],
  ])("%s", async (_what, fields, found) => {
    await server(fields);
    expect(await ports.serverPortIn(["local"], CN)).toEqual(found);
  });

  it("a module's of the panel's, also while it does not run: on the panel's machine alone", async () => {
    const { InstalledModuleModel } = await import("@/lib/db/models/installed-module");
    await InstalledModuleModel.collection.insertMany([{ moduleId: "a", assignedPort: 3100 }, { moduleId: "b", assignedPort: 44960 }, { moduleId: "c" }]);
    try {
      expect(await ports.serverPortIn(["local"], CN)).toEqual({ port: 44960, protocol: "tcp" });
      expect(await ports.serverPortIn(["a".repeat(24)], CN)).toBeNull();
    } finally {
      await InstalledModuleModel.collection.deleteMany({});
    }
  });

  it("a server on its way here, and one of the servers runner on this machine", async () => {
    const node = "a".repeat(24);
    const id = new mongoose.Types.ObjectId();
    await server({ host: "b".repeat(24), port: 30000, move: { id, to: "local", since: new Date(), port: 44970 } });
    expect(await ports.serverPortIn(["local"], CN)).toEqual({ port: 44970, protocol: "tcp" });
    expect(await ports.serverPortIn([node], CN)).toBeNull();
    await ServerModel.deleteMany({});
    await server({ host: node, port: 44980 });
    expect(await ports.serverPortIn(["local"], CN)).toBeNull();
    expect(await ports.serverPortIn(["local", node], CN)).toEqual({ port: 44980, protocol: "tcp" });
  });

  it("25565 is the router's where servers are reached by name", async () => {
    await SystemSettingsModel.create({ key: "system", playersDomain: "play.example.com" });
    const added = await waiting();
    const { refused } = await tryEnroll(added.token, proven(added.token, { proxyPort: 25565 }));
    expect(refused?.message).toContain("Port 25565 is the panel's router's");
    expect((await tryEnroll(added.token, proven(added.token))).enrolled).not.toBeNull();
  });

  it("a server that gets 44960 while the node enrolls: never both", async () => {
    for (let round = 0; round < 20; round++) {
      await NodeModel.deleteMany({});
      await ServerModel.deleteMany({});
      const added = await waiting();
      // The locked part of a create: the check, then the record.
      const create = () =>
        folders.withServerNamesLock(null, async () => {
          if (await ports.findPortUse({ ports: [44960], quick: true })) return false;
          await server({ port: 44960, portKeys: reservations.keysOn(null, [{ port: 44960, protocol: "tcp" }]) });
          return true;
        });
      const enroll = () => tryEnroll(added.token, proven(added.token)).then((r) => !!r.enrolled);
      const [first, second] = await Promise.all(round % 2 ? [create(), enroll()] : [enroll(), create()]);
      expect([first, second].filter(Boolean)).toHaveLength(1);
    }
  }, 60_000);
});
