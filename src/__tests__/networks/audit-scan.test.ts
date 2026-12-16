import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { CLOUDNET_CURRENT } from "@/host/protocol/cloudnet-releases";
import { sha256Hex } from "@/host/protocol/codec";
import { generateKeyPair, signBytes } from "@/host/protocol/keys";
import { PROTOCOL, statement } from "@/host/protocol/messages";
import { NODES_LOG_KEY, networkLogKey } from "@/lib/constants/nodes";
import { PROJECT_LOG_ACTIONS, type ProjectLogAction } from "@/lib/db/models/project-log";
import { APP_VERSION } from "@/lib/version";
import { playerUuid, saidPlayer, saidService, saidTask, serviceId } from "./cloudnet-samples";
import { json } from "./fake-cluster";
import { FakeDisk, MADE } from "./fake-disk";
import { FakeServices } from "./fake-services";
import { FakeTemplates } from "./fake-templates";
import { activeCloudnetNode, callRoute, cookieFor, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// The audit log (#65): whoever changes a network or a CloudNet node is in it.
// Every handler under src/app/api/networks and src/app/api/nodes that changes
// something is called here and must write its entry, with who did it and what
// (a command's full text, a file's path), or stand in a list with the reason
// why it does not. A route that is added without either fails the first test.
// The node is played at the outbox, so all of the panel's code runs.

const world = vi.hoisted(() => ({
  services: null as unknown as import("./fake-services").FakeServices,
  templates: null as unknown as import("./fake-templates").FakeTemplates,
  disk: null as unknown as import("./fake-disk").FakeDisk,
  /** What the node was asked that changes something. */
  changes: [] as string[],
  reads: new Set(["hostMetrics", "ports", "files.list", "files.read", "files.links", "backups.list", "cluster"].map((name) => `cloudnet.${name}`)),
}));

vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: async (nodeId: string, type: string, args: Record<string, unknown>) => {
    if (type === "cloudnet.rest") {
      if (args.method !== "GET") world.changes.push(`${args.method} ${args.path}`);
      return String(args.path).startsWith("/api/v3/template") ? world.templates.rest(nodeId, args) : world.services.rest(nodeId, args);
    }
    if (!world.reads.has(type)) world.changes.push(type);
    if (type === "cloudnet.restUpload") {
      const { path: to, query, transfer, size } = args as { path: string; query: Record<string, string>; transfer: string; size: number };
      return world.templates.upload(nodeId, { path: to, query }, world.disk.moved.get(transfer)!.bytes, size);
    }
    if (type === "cloudnet.files.links") return world.templates.disk(nodeId, type, args);
    if (/^cloudnet\.(files|backups)\./.test(type)) return world.disk.order(nodeId, type, args);
    if (type === "cloudnet.hostMetrics") return world.services.metrics(nodeId);
    if (/Port$|\.ports$/.test(type)) return { opened: [], fixed: [] };
    if (type === "cloudnet.restart") return { state: "restarting" };
    if (type === "cloudnet.update") return { state: "updating" };
    throw new Error(`Not asked of a node: ${type}`);
  },
}));
vi.mock("@/lib/nodes/transfer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/transfer")>()),
  sendForOrder: (...a: Parameters<FakeDisk["send"]>) => world.disk.send(...a),
  receiveForOrder: (...a: Parameters<FakeDisk["receive"]>) => world.disk.receive(...a),
  assertTransferRoom: () => {},
}));
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: () => true,
  isConnected: () => true,
}));
// The panel's own machine, with its router: for a network whose node is there (#64).
vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  const { fakeHost } = await import("../nodes/harness/fake-host");
  const { host } = fakeHost("local");
  return {
    ...real,
    panelEngineId: async () => "engine-one",
    getLocalHost: () => host,
    hostFor: (record: Parameters<typeof real.hostFor>[0]) => (real.isLocalHost(record) ? host : real.hostFor(record)),
  };
});
// The changes of a cluster take minutes and have their own tests: here they are asked for, logged, and over at once.
vi.mock("@/lib/networks/cluster-job", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/networks/cluster-job")>();
  return { ...real, startJob: (...[id, actorId, about]: Parameters<typeof real.startJob>) => real.startJob(id, actorId, about, async () => {}) };
});

setUpNetworkDb();

const CLOUDNET = CLOUDNET_CURRENT.version;
const OLD_CLOUDNET = "4.0.0-RC16";
const RUNNER = "1.3.0";
const TEMPLATE = "local/Lobby/default";
const ANNA = playerUuid(1);
const ENV = ["AETHERA_DATA_DIR", "AETHERA_BACKUP_DIR", "APP_PUBLIC_URL", "AETHERA_CLOUDNET_RUNNER"];
const before = new Map(ENV.map((name) => [name, process.env[name]]));
const modules: Record<string, Record<string, unknown>> = {};

let root: string;
let f: NetworkFixture;
let node: string;
let models: {
  log: typeof import("@/lib/db/models/project-log").ProjectLogModel;
  network: typeof import("@/lib/db/models/network").NetworkModel;
  node: typeof import("@/lib/db/models/node").NodeModel;
  user: typeof import("@/lib/db/models/user").UserModel;
  backup: typeof import("@/lib/db/models/network-backup").NetworkBackupModel;
  job: typeof import("@/lib/db/models/async-job").AsyncJobModel;
};
let resets: (() => void)[];

// --- the routes ---------------------------------------------------------------

const API = path.join(process.cwd(), "src", "app", "api");
const CHANGES = ["POST", "PUT", "PATCH", "DELETE"];
/** Enrolling a node is its runner's own call, and the only one of a runner's here. */
const ENROLL = "runner/enroll";
const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const FILES = ["networks", "nodes", ENROLL].flatMap((folder) => filesUnder(path.join(API, folder))).filter((file) => /route\.[jt]sx?$/.test(file));
const routeOf = (file: string) => path.dirname(path.relative(API, file)).split(path.sep).join("/");

// --- what each is called with, and the entry it must leave ----------------------

interface Call {
  /** Beside `key`, `nodeId` and `id`, which are the network's and its node's. */
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
}
interface Row {
  title: string;
  /** Who does it: the network's owner, or else its admin. */
  by?: "owner";
  call: Call | (() => Promise<Call>);
  writes: ProjectLogAction;
  details?: () => Record<string, unknown>;
  /** In the nodes' log, not the network's. */
  nodes?: true;
  /** What the entry waits for, after the answer. */
  then?: () => Promise<unknown>;
  /** Why it acts before its entry is there. */
  actsFirst?: string;
  /** What stays when its entry cannot be written, and does no harm. */
  leaves?: string;
}

const service = { params: { name: "Survival-1" } };
const template = { params: { storage: "local", prefix: "Lobby", name: "default" } };
const onNode = (more: Record<string, unknown> = {}) => () => ({ nodeId: node, nodeName: "vm-a", ...more });
const ofService = (more: Record<string, unknown> = {}) => onNode({ service: "Survival-1", ...more });
const ofTemplate = (more: Record<string, unknown> = {}) => onNode({ template: TEMPLATE, ...more });

const REVOKES = "a key that may be stolen is taken away whether or not the log can be written";
const UPDATES = "logged with what came of it; until then the node's record names it and who started it";
/** After `step`, this call. */
const after = (step: () => Promise<unknown>, call: Call) => async () => {
  await step();
  return call;
};

async function backup(): Promise<string> {
  const id = new mongoose.Types.ObjectId().toString();
  await models.backup.create({
    _id: id, network: f.id, service: "Survival-1", node, createdBy: f.users.manager, state: "ready", size: MADE.size, saved: "saved",
  });
  world.disk.keep(id, "Survival-1");
  return id;
}

/** An upload whose one piece has arrived: what "finish" is about. */
async function uploaded(route: string, params: Record<string, string>, purpose: string): Promise<Record<string, string>> {
  const uploadId = randomUUID();
  const bytes = new TextEncoder().encode("a file");
  const req = new NextRequest(`http://localhost:3000/api?node=${node}`, {
    method: "PUT",
    headers: {
      cookie: await cookieFor(actor()),
      "content-length": String(bytes.byteLength),
      "x-upload-offset": "0",
      "x-upload-size": String(bytes.byteLength),
      "x-upload-purpose": purpose,
    },
    body: bytes,
  });
  const put = modules[`networks/[key]/${route}/uploads/[uploadId]`].PUT as (r: NextRequest, c: unknown) => Promise<Response>;
  expect((await put(req, { params: Promise.resolve({ key: f.key, uploadId, ...params }) })).status).toBe(200);
  return { ...params, uploadId };
}

const outdated = async () => {
  await models.node.updateOne({ _id: node }, { $set: { cloudnetVersion: OLD_CLOUDNET, runnerVersion: APP_VERSION } });
  await models.network.updateOne({ _id: f.id }, { $set: { cloudnetVersion: OLD_CLOUDNET } });
};
const inCluster = () =>
  models.node.updateOne({ _id: node }, { $set: { cluster: { state: "member", address: "10.64.0.1", publicKey: `${"k".repeat(43)}=`, outdated: false } } });
/** A removal of the node waits for its services. The owner began it. */
const removing = () =>
  models.network.updateOne(
    { _id: f.id },
    {
      $set: {
        "cluster.job": {
          id: randomUUID(), kind: "remove", nodeId: new mongoose.Types.ObjectId(node), nodeName: "vm-a", step: "drain", state: "running",
          by: new mongoose.Types.ObjectId(f.users.owner), startedAt: new Date(), beat: new Date(), asked: null, error: null, errorNodes: [],
        },
      },
    },
  );
async function second(): Promise<string> {
  const id = await activeCloudnetNode(f.id, "vm-b");
  await models.node.updateOne({ _id: id }, { $set: { seenAddress: "203.0.113.2", enrolledAt: new Date() } });
  return id;
}
const stopped = async () => {
  for (const one of world.services.services) Object.assign(one, { lifeCycle: "PREPARED", connectedTime: -1, processSnapshot: { pid: -1 } });
};
const runnerSaysNew = async () =>
  (await import("@/lib/nodes/node-update.service")).noteRunnerVersion(node, { version: RUNNER, protocol: PROTOCOL } as never, null);

/** The node runs on the panel's own machine, whose servers have a domain; `name`: the network's under it. */
const onPanelMachine = (name?: string) => async () => {
  const { SystemSettingsModel } = await import("@/lib/db/models/system-settings");
  await SystemSettingsModel.updateOne({ key: "system" }, { $set: { playersDomain: "mc.example.com" } }, { upsert: true });
  // The test before this one had such a node, and the name.
  await models.node.updateMany({}, { $unset: { local: 1 } });
  await models.network.updateMany({}, { $unset: { localRoute: 1 } });
  await (await import("@/lib/db/models/route-hold")).RouteHoldModel.deleteMany({});
  await models.node.updateOne(
    { _id: node },
    { $set: { local: { engine: "engine-one", hosts: ["local"], proxyPort: 44950, servicePorts: [44955, 45954], memoryMaxMb: 4096, at: new Date() } } },
  );
  if (name) await models.network.updateOne({ _id: f.id }, { $set: { localRoute: { name, proxyProtocol: false } } });
};

const COMMAND = "tasks task Lobby set minServiceCount 2 --force";
const PORT = { port: 25570, proto: "udp" };

const LOGGED: Record<string, Row[]> = {
  "networks POST": [{ title: "a network is made", call: { body: { name: "Hub", key: "hub" } }, writes: "NETWORK_CREATED", details: () => ({ networkKey: "hub" }) }],
  "networks/[key] PATCH": [{ title: "a network is renamed", call: { body: { name: "Other" } }, writes: "NETWORK_UPDATED" }],
  "networks/[key] DELETE": [
    {
      title: "a network is deleted",
      by: "owner",
      call: async () => {
        await models.node.deleteMany({});
        return { body: { confirm: "Lobby net" } };
      },
      writes: "NETWORK_DELETED",
    },
  ],
  "networks/[key]/local-route PUT": [
    {
      title: "a network gets a hostname",
      call: after(onPanelMachine(), { body: { name: "lobby", proxyProtocol: true } }),
      writes: "NETWORK_ROUTE_CHANGED",
      details: () => ({ from: null, to: "lobby", proxyProtocol: true }),
    },
  ],
  "networks/[key]/local-route DELETE": [
    { title: "a network's hostname is taken away", call: after(onPanelMachine("lobby"), {}), writes: "NETWORK_ROUTE_CHANGED", details: () => ({ from: "lobby", to: null }) },
  ],
  "networks/[key]/members POST": [
    { title: "a member is added", call: async () => ({ body: { userId: f.users.outsider, role: "viewer" } }), writes: "NETWORK_MEMBER_ADDED", details: () => ({ role: "viewer" }) },
  ],
  "networks/[key]/members/[userId] PATCH": [
    {
      title: "a member gets another role",
      call: async () => ({ params: { userId: f.users.viewer }, body: { role: "manager" } }),
      writes: "NETWORK_MEMBER_ROLE_CHANGED",
      details: () => ({ from: "viewer", to: "manager" }),
    },
  ],
  "networks/[key]/members/[userId] DELETE": [
    { title: "a member is removed", call: async () => ({ params: { userId: f.users.viewer } }), writes: "NETWORK_MEMBER_REMOVED" },
  ],
  "networks/[key]/cloudnet-update POST": [
    {
      title: "CloudNet is updated",
      call: after(outdated, { body: { version: CLOUDNET } }),
      writes: "NETWORK_CLOUDNET_UPDATED",
      details: () => ({ from: OLD_CLOUDNET, to: CLOUDNET, result: "started" }),
    },
  ],

  // The nodes
  "networks/[key]/nodes POST": [
    {
      title: "a node is added",
      call: { body: { name: "vm-b" } },
      writes: "NETWORK_NODE_ADDED",
      details: () => ({ nodeName: "vm-b" }),
      leaves: "a pending node nobody got the install command of",
    },
  ],
  "networks/[key]/nodes/[nodeId]/revoke POST": [{ title: "a node is revoked", call: {}, writes: "NODE_REVOKED", details: onNode(), nodes: true, actsFirst: REVOKES }],
  "networks/[key]/nodes/[nodeId]/update POST": [
    { title: "a runner is updated", call: {}, writes: "NODE_UPDATED", details: onNode({ to: RUNNER }), nodes: true, then: runnerSaysNew, actsFirst: UPDATES },
  ],
  "networks/[key]/nodes/[nodeId]/ports POST": [
    { title: "a port is opened", call: { body: PORT }, writes: "NODE_PORT_OPENED", details: onNode({ ...PORT, result: "requested" }), nodes: true },
  ],
  "networks/[key]/nodes/[nodeId]/ports DELETE": [
    { title: "a port is closed", call: { body: PORT }, writes: "NODE_PORT_CLOSED", details: onNode({ ...PORT, result: "requested" }), nodes: true },
  ],
  "networks/[key]/nodes/[nodeId]/endpoint PUT": [
    { title: "a node's endpoint is set", call: { body: { host: "198.51.100.7", port: 51821 } }, writes: "NETWORK_NODE_ENDPOINT", details: onNode({ endpoint: "198.51.100.7:51821" }) },
  ],
  "networks/[key]/nodes/[nodeId]/connect POST": [
    {
      title: "a node is connected",
      call: async () => ({ params: { nodeId: await second() }, body: { restart: true } }),
      writes: "NETWORK_NODE_CONNECTED",
      details: () => ({ nodeName: "vm-b", result: "requested" }),
    },
  ],
  "networks/[key]/nodes/[nodeId]/removal POST": [
    { title: "a removal begins", call: { body: { action: "start", wait: true } }, writes: "NETWORK_NODE_REMOVED", details: onNode({ result: "requested" }) },
    { title: "the wait of a removal is ended", call: after(removing, { body: { action: "now" } }), writes: "NETWORK_NODE_REMOVED", details: onNode({ result: "now" }) },
    { title: "a removal is taken back", call: after(removing, { body: { action: "cancel" } }), writes: "NETWORK_NODE_REMOVED", details: onNode({ result: "cancelled" }) },
  ],
  "networks/[key]/cluster POST": [
    { title: "all get the addresses again", call: after(inCluster, { body: { action: "apply" } }), writes: "NETWORK_CLUSTER_APPLIED", details: () => ({ result: "requested" }) },
    {
      title: "the last node is alone again",
      call: after(inCluster, { body: { action: "standalone", restart: true } }),
      writes: "NETWORK_NODE_STANDALONE",
      details: onNode({ result: "requested" }),
    },
  ],

  // The consoles: the whole line
  "networks/[key]/console POST": [
    { title: "a node gets a command", call: async () => ({ body: { nodeId: node, command: COMMAND } }), writes: "NETWORK_CONSOLE_COMMAND", details: onNode({ command: COMMAND }) },
  ],
  "networks/[key]/services/[name]/command POST": [
    { title: "a service gets a command", call: { ...service, body: { command: "op Anna  --now" } }, writes: "NETWORK_SERVICE_COMMAND", details: ofService({ command: "op Anna  --now" }) },
  ],

  // The services
  "networks/[key]/services/[name]/lifecycle POST": [
    { title: "a service is started", call: after(stopped, { ...service, body: { action: "start" } }), writes: "NETWORK_SERVICE_STARTED", details: ofService() },
    { title: "a service is stopped", call: { ...service, body: { action: "stop" } }, writes: "NETWORK_SERVICE_STOPPED", details: ofService() },
    { title: "a service is ended by CloudNet", call: { ...service, body: { action: "force" } }, writes: "NETWORK_SERVICE_STOPPED", details: ofService({ forced: true }) },
    { title: "a service is restarted", call: { ...service, body: { action: "restart" } }, writes: "NETWORK_SERVICE_RESTARTED", details: ofService() },
  ],
  "networks/[key]/services/[name]/files PUT": [
    { title: "a file is saved", call: { ...service, body: { path: "plugins/a.yml", content: "x" } }, writes: "NETWORK_FILE_WRITTEN", details: ofService({ path: "plugins/a.yml" }) },
  ],
  "networks/[key]/services/[name]/files POST": [
    { title: "a folder is made", call: { ...service, body: { folder: "maps" } }, writes: "NETWORK_FOLDER_CREATED", details: ofService({ path: "maps" }) },
    {
      title: "a file is moved",
      call: { ...service, body: { from: "server.properties", to: "old.properties" } },
      writes: "NETWORK_FILE_MOVED",
      details: ofService({ path: "server.properties", to: "old.properties" }),
    },
  ],
  "networks/[key]/services/[name]/files DELETE": [
    { title: "a file is deleted", call: { ...service, query: { path: "server.properties" } }, writes: "NETWORK_FILE_DELETED", details: ofService({ path: "server.properties" }) },
  ],
  "networks/[key]/services/[name]/uploads/[uploadId]/finish POST": [
    {
      title: "an upload is put in place",
      call: async () => ({ params: await uploaded("services/[name]", service.params, "service-file"), body: { path: "plugins/b.jar" } }),
      writes: "NETWORK_FILE_WRITTEN",
      details: ofService({ path: "plugins/b.jar" }),
    },
  ],
  "networks/[key]/services/[name]/backups POST": [{ title: "a backup is started", call: service, writes: "NETWORK_BACKUP_CREATED", details: ofService() }],
  "networks/[key]/backups PUT": [
    { title: "the rule for backups is changed", call: { body: { keep: 3, days: null } }, writes: "NETWORK_BACKUP_RULE_CHANGED", details: () => ({ keep: 3, days: null }) },
  ],
  "networks/[key]/backups/[backupId] DELETE": [
    { title: "a backup is deleted", call: async () => ({ params: { backupId: await backup() } }), writes: "NETWORK_BACKUP_DELETED", details: ofService() },
  ],
  "networks/[key]/backups/[backupId]/restore POST": [
    { title: "a backup is put back", call: async () => ({ params: { backupId: await backup() } }), writes: "NETWORK_BACKUP_RESTORED", details: ofService() },
  ],

  // The templates
  "networks/[key]/templates POST": [
    {
      title: "a template is made",
      call: async () => ({ body: { node, storage: "local", prefix: "Hub", name: "default" } }),
      writes: "NETWORK_TEMPLATE_CREATED",
      details: onNode({ template: "local/Hub/default" }),
    },
  ],
  "networks/[key]/templates/[storage]/[prefix]/[name] DELETE": [
    { title: "a template is deleted", call: { ...template, body: { confirm: TEMPLATE } }, writes: "NETWORK_TEMPLATE_DELETED", details: ofTemplate() },
  ],
  "networks/[key]/templates/[storage]/[prefix]/[name]/copy POST": [
    {
      title: "a template is copied to the other nodes",
      call: async () => {
        const other = await activeCloudnetNode(f.id, "vm-b");
        await models.node.updateOne({ _id: other }, { $set: { cluster: { state: "member", address: "10.99.0.2", cloudnetId: "Node-2" } } });
        world.services.add(other, "Node-2");
        return template;
      },
      writes: "NETWORK_TEMPLATE_COPIED",
      details: ofTemplate({ nodes: ["vm-b"] }),
    },
  ],
  "networks/[key]/templates/[storage]/[prefix]/[name]/files PUT": [
    {
      title: "a template's file is saved",
      call: { ...template, body: { path: "a.yml", content: "x" } },
      writes: "NETWORK_TEMPLATE_FILE_WRITTEN",
      details: ofTemplate({ path: "a.yml" }),
    },
  ],
  "networks/[key]/templates/[storage]/[prefix]/[name]/files POST": [
    { title: "a template's folder is made", call: { ...template, body: { folder: "maps" } }, writes: "NETWORK_TEMPLATE_FOLDER_CREATED", details: ofTemplate({ path: "maps" }) },
  ],
  "networks/[key]/templates/[storage]/[prefix]/[name]/files DELETE": [
    {
      title: "a template's file is deleted",
      call: { ...template, query: { path: "server.properties", kind: "file" } },
      writes: "NETWORK_TEMPLATE_FILE_DELETED",
      details: ofTemplate({ path: "server.properties" }),
    },
  ],
  "networks/[key]/templates/[storage]/[prefix]/[name]/uploads/[uploadId]/finish POST": [
    {
      title: "an upload is put in a template",
      call: async () => ({
        params: await uploaded("templates/[storage]/[prefix]/[name]", template.params, "template-file"),
        body: { path: "plugins/b.jar" },
      }),
      writes: "NETWORK_TEMPLATE_FILE_WRITTEN",
      details: ofTemplate({ path: "plugins/b.jar" }),
    },
  ],

  // The players
  "networks/[key]/players/[playerId]/kick POST": [
    {
      title: "a player is kicked",
      call: { params: { playerId: ANNA }, body: { reason: "AFK" } },
      writes: "NETWORK_PLAYER_KICKED",
      details: () => ({ playerId: ANNA, playerName: "Anna", reason: "AFK" }),
    },
  ],
  "networks/[key]/players/[playerId]/send POST": [
    {
      title: "a player is sent",
      call: { params: { playerId: ANNA }, body: { target: "Lobby-1" } },
      writes: "NETWORK_PLAYER_SENT",
      details: () => ({ playerId: ANNA, playerName: "Anna", server: "Lobby-1" }),
    },
  ],

  // The page of all nodes, for a CloudNet node
  "nodes/[id]/cloudnet/restart POST": [
    { title: "CloudNet is restarted", call: {}, writes: "CLOUDNET_RESTARTED", details: onNode({ result: "requested" }), nodes: true },
  ],
  "nodes/[id]/ports POST": [
    { title: "a port is opened there", call: { body: PORT }, writes: "NODE_PORT_OPENED", details: onNode({ ...PORT, result: "requested" }), nodes: true },
  ],
  "nodes/[id]/ports DELETE": [
    { title: "a port is closed there", call: { body: PORT }, writes: "NODE_PORT_CLOSED", details: onNode({ ...PORT, result: "requested" }), nodes: true },
  ],
  "nodes/[id]/remove POST": [{ title: "a node is removed there", call: { body: { leaveData: false } }, writes: "NODE_REMOVED", details: onNode(), nodes: true, actsFirst: REVOKES }],
  "nodes/[id]/revoke POST": [{ title: "a node is revoked there", call: {}, writes: "NODE_REVOKED", details: onNode(), nodes: true, actsFirst: REVOKES }],
  "nodes/[id]/update POST": [
    { title: "a runner is updated there", call: {}, writes: "NODE_UPDATED", details: onNode({ to: RUNNER }), nodes: true, then: runnerSaysNew, actsFirst: UPDATES },
  ],
  "nodes/update POST": [
    { title: "every runner is updated", call: {}, writes: "NODE_UPDATED", details: onNode({ to: RUNNER }), nodes: true, then: runnerSaysNew, actsFirst: UPDATES },
  ],
};

/** Changing handlers that write no entry, and why. */
const NOT_LOGGED: Record<string, string> = {
  "networks/[key]/services/[name]/uploads/[uploadId] PUT": "a piece waits in the panel's own folder; it reaches a node with finish, which is logged",
  "networks/[key]/services/[name]/uploads/[uploadId] DELETE": "takes away pieces no node has seen",
  "networks/[key]/templates/[storage]/[prefix]/[name]/uploads/[uploadId] PUT": "a piece waits in the panel's own folder; it reaches a node with finish, which is logged",
  "networks/[key]/templates/[storage]/[prefix]/[name]/uploads/[uploadId] DELETE": "takes away pieces no node has seen",
};

/** Those of the servers nodes: each refuses a CloudNet node, which is tried below. */
const NOT_FOR_CLOUDNET: Record<string, Call> = {
  "nodes POST": { body: { name: "vm-c", role: "cloudnet" } },
  "nodes/[id] PATCH": { body: { address: "mc.example.com" } },
  "nodes/[id]/empty POST": { body: { to: "local" } },
  "nodes/[id]/empty/confirm POST": {},
  "nodes/[id]/empty/port POST": { body: { serverId: "65f0000000000000000000a1", port: 25566 } },
  "nodes/[id]/empty/stop POST": {},
  "nodes/[id]/router/restart POST": {},
};

/** The log's actions about networks that no row above writes, and where they come from. */
const ELSEWHERE: Partial<Record<ProjectLogAction, string>> = {
  NETWORK_NODE_SHUT_OUT: "the panel's own, when another node lets go of a revoked one (cluster.test.ts)",
  NETWORK_TEMPLATE_UNPACKED: "the same finish, for a zip (template-routes.test.ts)",
};

const ROWS = Object.entries(LOGGED).flatMap(([handler, rows]) => rows.map((row) => [row.title, handler, row] as const));

// --- the fixture ------------------------------------------------------------------

/** An admin of the network who may also manage nodes and make networks. */
const actor = () => f.users.admin;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-audit-scan-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backups");
  process.env.APP_PUBLIC_URL = "https://panel.example.com";
  process.env.AETHERA_CLOUDNET_RUNNER = `${RUNNER} ${"a".repeat(64)} ${"b".repeat(64)}`;
  for (const file of FILES) modules[routeOf(file)] = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as Record<string, unknown>;
  models = {
    log: (await import("@/lib/db/models/project-log")).ProjectLogModel,
    network: (await import("@/lib/db/models/network")).NetworkModel,
    node: (await import("@/lib/db/models/node")).NodeModel,
    user: (await import("@/lib/db/models/user")).UserModel,
    backup: (await import("@/lib/db/models/network-backup")).NetworkBackupModel,
    job: (await import("@/lib/db/models/async-job")).AsyncJobModel,
  };
  resets = [
    (await import("@/lib/networks/network-state")).forgetNetworkStates,
    (await import("@/lib/networks/cloudnet-client")).forgetCloudnetIdentities,
    (await import("@/lib/networks/console.service")).forgetConsoleLocks,
    (await import("@/lib/networks/service-stops")).forgetServiceStops,
    (await import("@/lib/networks/network-backups.service")).forgetNetworkBackups,
    (await import("@/lib/networks/template-transfers")).forgetTemplateTransfers,
    (await import("@/lib/nodes/cloudnet.service")).forgetHelperLocks,
    (await import("@/lib/nodes/limits")).resetRateLimits,
  ];
});
afterAll(async () => {
  for (const [name, value] of before) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const reset of resets) reset();
  await models.backup.deleteMany({});
  const { services, templates, disk } = Object.assign(world, { services: new FakeServices(), templates: new FakeTemplates(), disk: new FakeDisk() });
  services.services = [
    saidService("Lobby"),
    saidService("Proxy", { environment: "VELOCITY", number: 2 }),
    saidService("Survival", { isStatic: true, autoDeleteOnStop: false }),
  ];
  services.tasks = [saidTask("Lobby"), saidTask("Survival", { staticServices: true, autoDeleteOnStop: false, minServiceCount: 0 })];
  services.players = [saidPlayer(1, "Anna", serviceId("Proxy", { environment: "VELOCITY", number: 2 }), serviceId("Lobby"))];
  const done = { status: 204, contentType: null, body: "" };
  services.instead.set(`/api/v3/player/online/${ANNA}/kick`, () => done);
  services.instead.set(`/api/v3/player/online/${ANNA}/connectService`, () => done);
  services.instead.set("/api/v3/cluster/Node-1/command", () => json({ lines: [] }));
  templates.add(TEMPLATE, { "server.properties": "motd=hi" });
  disk.add("Survival-1", { "server.properties": "motd=hi" });

  f = await networkFixture();
  await models.user.updateOne({ _id: actor() }, { $set: { permissions: ["nodes.manage", "networks.create"].map((name) => ({ name, allow: true })) } });
  node = await activeCloudnetNode(f.id, "vm-a");
  await models.node.updateOne({ _id: node }, { $set: { cloudnetVersion: CLOUDNET, seenAddress: "203.0.113.1", enrolledAt: new Date(0) } });
  await models.network.updateOne({ _id: f.id }, { $set: { cloudnetVersion: CLOUDNET } });
  services.add(node, "Node-1");
  // An update of CloudNet is begun here, and carried out in its own test.
  globalThis.aetheraCloudnetUpdates = new Set([f.id]);
  const { rememberStaticServices } = await import("@/lib/networks/service-records");
  const { survival } = await import("./service-fixture");
  await rememberStaticServices(f.id, [survival(node)]);
  world.changes.length = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await (await import("@/lib/networks/cluster-job")).jobDone(f.id);
  globalThis.aetheraCloudnetUpdates = undefined;
});

async function run(handler: string, call: Call, user = actor()): Promise<Response> {
  const [route, method] = handler.split(" ");
  return callRoute(modules[route][method], {
    method,
    user,
    params: { key: f.key, nodeId: node, id: node, ...call.params },
    url: `/api/networks?${new URLSearchParams({ node, ...call.query })}`,
    body: call.body,
  });
}
const callOf = (row: Row) => (typeof row.call === "function" ? row.call() : row.call);
const byOf = (row: Row) => (row.by === undefined ? actor() : f.users[row.by]);

/** The panel's records of its networks, nodes and backups. A change of a cluster that was not begun leaves no job. */
async function records(): Promise<unknown> {
  const networks = (await models.network.find().lean()).map(({ cluster, ...network }) => ({
    ...network,
    updatedAt: null,
    job: cluster?.job ?? null,
    range: cluster?.range ?? null,
  }));
  return JSON.parse(JSON.stringify([networks, await models.node.find().lean(), await models.backup.find().lean()]));
}

// --- the tests ----------------------------------------------------------------------

describe("the audit log", () => {
  it("has every changing handler of the networks and the nodes in one of the lists here", () => {
    const found = Object.entries(modules)
      .filter(([route]) => route !== ENROLL)
      .flatMap(([route, handlers]) => CHANGES.filter((method) => method in handlers).map((method) => `${route} ${method}`));
    expect(found.sort()).toEqual([...Object.keys(LOGGED), ...Object.keys(NOT_LOGGED), ...Object.keys(NOT_FOR_CLOUDNET)].sort());
  });

  it("knows no action about networks that nothing writes", () => {
    const written = new Set<string>(ROWS.map(([, , row]) => row.writes));
    expect(PROJECT_LOG_ACTIONS.filter((a) => /^(NETWORK|NODE_PORT|CLOUDNET)_/.test(a) && !written.has(a) && !(a in ELSEWHERE))).toEqual([]);
  });

  it.each(ROWS)("says who and what when %s (%s)", async (_title, handler, row) => {
    const call = await callOf(row);
    const last = (await models.log.findOne().sort({ _id: -1 }).lean())?._id;
    const res = await run(handler, call, byOf(row));
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    await row.then?.();
    // Some are written by a job the answer names.
    const entry = await vi.waitFor(async () => {
      const first = await models.log.findOne({ action: row.writes, ...(last ? { _id: { $gt: last } } : {}) }).sort({ _id: 1 }).lean();
      expect(first).not.toBeNull();
      return first!;
    });
    expect(entry.actor.toString()).toBe(byOf(row));
    expect(entry.details).toMatchObject(row.details?.() ?? {});
    const network = handler === "networks POST" ? String(entry.details.networkId) : f.id;
    expect(entry.projectKey).toBe(row.nodes ? NODES_LOG_KEY : networkLogKey(network));
    if (!row.nodes) expect(entry.details.networkId).toBe(network);
  });

  it.each(ROWS.filter(([, , row]) => !row.actsFirst))("is written first: without its entry nothing is done when %s (%s)", async (_title, handler, row) => {
    const call = await callOf(row);
    world.changes.length = 0;
    const was = await records();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const write = vi.spyOn(models.log, "create").mockRejectedValue(new Error("the log is away"));
    // Some failures are Next's to answer.
    const res = await run(handler, call, byOf(row)).catch(() => null);
    if (res?.status === 202) {
      const { jobId } = (await res.json()) as { jobId: string };
      await vi.waitFor(async () => expect((await models.job.findById(jobId).lean())?.status).toBe("error"));
    } else {
      expect(res?.status ?? 500).toBeGreaterThanOrEqual(400);
    }
    expect(write).toHaveBeenCalled();
    expect(world.changes).toEqual([]);
    if (row.leaves === undefined) expect(await records()).toEqual(was);
  });

  it.each(Object.entries(NOT_FOR_CLOUDNET))("has nothing to say of %s: it refuses a CloudNet node", async (handler, call) => {
    const was = [await records(), await models.log.countDocuments()];
    const res = await run(handler, call);
    expect(Math.floor(res.status / 100), String(res.status)).toBe(4);
    expect([await records(), await models.log.countDocuments()]).toEqual(was);
    expect(world.changes).toEqual([]);
  });

  it("says which node enrolled and which try was refused, under who made the token, and not the token", async () => {
    const { addNode } = await import("@/lib/nodes/node.service");
    const { token, nodeId } = await addNode("vm-b", actor(), { role: "cloudnet", network: { id: f.id } });
    const enroll = () => {
      const key = generateKeyPair();
      const proof = signBytes(key.privateKeyPem, statement("enroll", sha256Hex(token), key.publicKey));
      const body = { token, publicKey: key.publicKey, proof, runnerVersion: RUNNER, role: "cloudnet" };
      return callRoute(modules[ENROLL].POST, { method: "POST", user: null, body });
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await enroll()).status).toBe(200);
    expect((await enroll()).status).toBe(403);
    const entries = await models.log.find({ projectKey: NODES_LOG_KEY }).sort({ _id: 1 }).lean();
    expect(entries.map((e) => [e.action, e.actor.toString(), e.details.nodeId, e.details.reason])).toEqual([
      ["NODE_ADDED", actor(), nodeId, undefined],
      ["NODE_ENROLL_REFUSED", actor(), nodeId, "used"],
    ]);
    expect(JSON.stringify(entries)).not.toContain(token);
  });
});
