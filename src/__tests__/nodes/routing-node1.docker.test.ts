import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  CA_FILE,
  NODE1,
  PANEL_PORT,
  REGISTRY_ADDRESS,
  docker,
  exec,
  execAsync,
  resetNode1,
  up,
  type Harness,
} from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";
import type { ContainerSpec, Host, RoutingState, RoutingWish, ServerRef } from "@/host/types";
import { ROUTER_IMAGE } from "@/host/routing/router";
import { nodeMaker } from "./maker";

// Hostname routing on a node, for real (#78): the stand-in VM
// nodes-test-node1 with the runner built from this checkout, installed with
// --routing-subnet, and the panel's real handlers over https in this
// process. Servers of several projects answer through the one port 25565 by
// name, across a reboot of node1 and an update of its runner. The servers
// are the stand-in (../host/fixtures/stand-in-server, built in node1), made
// through the panel's host for the node and routed by its routing orders; the
// client runs in node1 from the same image.
//
// It needs node1 to reach Docker Hub: node1 pulls the router (itzg/mc-router)
// itself, by the digest the host code pins. A copy pushed to
// nodes-test-registry would not do: Docker pushes one platform's manifest,
// not the index, and the copy gets another digest.
//
// Opt in; it needs Docker and takes minutes. With at least 2 GB free in
// nodes-test-node1 (else: docker exec nodes-test-node1 sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches'):
//
//   npx tsx src/__tests__/nodes/harness/cli.ts image   (the runner from this checkout)
//   NODES_TEST_NODE1=1 npx vitest run src/__tests__/nodes/routing-node1.docker.test.ts
//
// A real Paper server behind the router as well, on request: it downloads
// the image itzg/minecraft-server and Paper, and needs about 1.5 GB more.
//
//   NODES_TEST_NODE1=1 NODES_TEST_ITZG=1 npx vitest run src/__tests__/nodes/routing-node1.docker.test.ts
//
// Afterwards: npx tsx src/__tests__/nodes/harness/cli.ts down

const ENABLED = process.env.NODES_TEST_NODE1 === "1";
const ITZG = process.env.NODES_TEST_ITZG === "1";
const VERSION = (JSON.parse(readFileSync("package.json", "utf-8")) as { version: string }).version;
const NEXT_VERSION = VERSION.replace(/^(\d+)\.(\d+)\.(\d+).*$/, (_all, major, minor, patch) => `${major}.${minor}.${Number(patch) + 1}`);
const STAND_IN_DIR = path.resolve(__dirname, "../host/fixtures/stand-in-server");
const DOMAIN = "node1.test";
const SUBNET = "10.213.0.0/16";
const DATA = "/home/.aethera/run";
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let nodes: typeof import("@/lib/nodes/node.service");
let updates: typeof import("@/lib/nodes/node-update.service");
let setup: typeof import("@/lib/nodes/setup");
let presence: typeof import("@/lib/nodes/presence");
let outbox: typeof import("@/lib/nodes/outbox");
let hosts: typeof import("@/lib/hosts");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;

const admin = new mongoose.Types.ObjectId().toString();
let nodeId = "";

const server = (projectKey: string, identifier: string): ServerRef => ({
  id: new mongoose.Types.ObjectId().toString(),
  projectKey,
  identifier,
});
const alpha = server("p1", "alpha");
const bravo = server("p2", "bravo");
const charlie = server("p3", "charlie");
const ghost = server("p1", "ghost");
const paper = server("p4", "paper");

/** The routes the panel wants on node1 now. */
let routes: RoutingWish["routes"] = [];
/** The client's address as the router names it to a server (the first case). */
let clientAddress = "";

interface StandInAnswer {
  name: string;
  proxy: boolean;
  source: string | null;
}

interface Inspected {
  Id: string;
  Config: { Image: string; Env: string[] };
  State: { Running: boolean; StartedAt: string };
  NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
}

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

const inNode1 = (script: string) => exec(NODE1.name, script).out.trim();
const host = (): Host => hosts.hostFor({ host: nodeId });
const apply = (): Promise<RoutingState> => host().routing.apply({ domain: DOMAIN, routes });

function inspect(name: string): Inspected | null {
  const run = exec(NODE1.name, `docker inspect ${name} 2>/dev/null`);
  return run.status === 0 ? (JSON.parse(run.out) as Inspected[])[0] : null;
}

function router(): Inspected {
  const found = inspect("aethera-router");
  if (!found) throw new Error("There is no aethera-router on node1");
  return found;
}

/** A stand-in server reached by name: it answers on SERVER_PORT with its name and how the connection came. */
function standIn(name: string, port: number, proxy: "paper" | "none"): ContainerSpec {
  return {
    preset: "minecraft",
    image: "nodes-test-mc",
    tag: "stable",
    env: { SERVER_PORT: String(port), STAND_IN_NAME: name },
    restartPolicy: "unless-stopped",
    routing: { proxy },
  };
}

/** The client in node1, to the router's port on node1, as a player's game would come. */
const clientCommand = (hostname: string, options: string[]) =>
  `docker run --rm --network host --entrypoint node nodes-test-mc:stable /client.mjs 127.0.0.1 25565 ${hostname} ${options.join(" ")}`;

async function client(hostname: string, ...options: string[]): Promise<string> {
  return (await execAsync(NODE1.name, clientCommand(hostname, options), { timeoutMs: 60_000 })).out.trim();
}

/** What the stand-in behind `<route>.<domain>` answers, once it answers. */
async function answerOf(route: string, timeoutMs = 120_000): Promise<StandInAnswer> {
  let line = "";
  await until(
    `${route}.${DOMAIN} answers`,
    async () => (line = await client(`${route}.${DOMAIN}`)).startsWith("{"),
    timeoutMs,
  );
  return JSON.parse(line) as StandInAnswer;
}

/** The client with --hold, in the background: its first line, then the rest when it ends. */
function heldClient(hostname: string, holdMs: number) {
  const child = spawn("docker", ["exec", NODE1.name, "sh", "-c", clientCommand(hostname, ["--hold", String(holdMs)])], {
    env: { ...process.env, MSYS_NO_PATHCONV: "1" },
  });
  let out = "";
  let errors = "";
  let ended = false;
  let firstLine: (line: string) => void = () => {};
  const first = new Promise<string>((resolve) => (firstLine = resolve));
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
    const end = out.indexOf("\n");
    if (end !== -1) firstLine(out.slice(0, end));
  });
  child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
  const kill = setTimeout(() => child.kill(), holdMs + 60_000);
  const rest = new Promise<string>((resolve) =>
    child.on("close", () => {
      ended = true;
      clearTimeout(kill);
      // Ended before a whole line: whatever it said.
      firstLine(`${out}${errors}`.trim());
      resolve(out.trim().split("\n").slice(1).join("\n"));
    }),
  );
  return { first, rest, ended: () => ended };
}

/**
 * The same runner as the next patch version, under another digest (as
 * update-node1.docker.test.ts): a runner takes a newer version only.
 */
function buildNextImage(): string {
  const tag = `${REGISTRY_ADDRESS}/aethera-runner:${NEXT_VERSION}`;
  const build = exec(
    NODE1.name,
    `docker build -q --build-arg AETHERA_RUNTIME_VERSION=${NEXT_VERSION} --label nodes-test.build=${Date.now()} -f /harness/src/Dockerfile.runner -t ${tag} /harness/src && docker push -q ${tag}`,
    { timeoutMs: 900_000 },
  );
  if (build.status !== 0) throw new Error(`Building the next runner image failed: ${build.out}`);
  const digest = inNode1(`docker inspect -f '{{index .RepoDigests 0}}' ${tag}`).split("@")[1];
  if (!/^sha256:[a-f0-9]{64}$/.test(digest ?? "")) throw new Error(`No digest for ${tag}`);
  // Taken off node1 again: the update pulls it as on a real node.
  exec(NODE1.name, `docker rmi ${tag} >/dev/null 2>&1; true`);
  return `${tag}@${digest}`;
}

describe.skipIf(!ENABLED)("hostname routing on node1: two projects' servers through one port (#78)", () => {
  beforeAll(async () => {
    harness = up();
    // The stand-in image, from the fixture folder, built in node1.
    exec(NODE1.name, "rm -rf /harness/stand-in");
    const copied = docker(["cp", STAND_IN_DIR, `${NODE1.name}:/harness/stand-in`]);
    if (copied.status !== 0) throw new Error(`copy the stand-in: ${copied.out}`);
    const built = exec(NODE1.name, "docker build -q -t nodes-test-mc:stable /harness/stand-in >/dev/null && echo built", {
      timeoutMs: 300_000,
    });
    if (!built.out.includes("built")) throw new Error(`stand-in image: ${built.out}`);

    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.APP_PUBLIC_URL = harness.panelUrl;
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    updates = await import("@/lib/nodes/node-update.service");
    setup = await import("@/lib/nodes/setup");
    presence = await import("@/lib/nodes/presence");
    outbox = await import("@/lib/nodes/outbox");
    hosts = await import("@/lib/hosts");
    NodeModel = (await import("@/lib/db/models/node")).NodeModel;
    updates.watchRunnerUpdates();

    panel = new TestPanel({
      host: harness.listenHost,
      port: PANEL_PORT,
      cert: harness.cert,
      key: harness.key,
      routes: await runnerRoutes(),
    });
    await panel.start();

    const added = await nodes.addNode("node1", await nodeMaker(admin));
    nodeId = added.nodeId;
    const command =
      `${setup.installCommand(harness.panelUrl, added.token)} --ca-cert ${CA_FILE}` +
      ` --allowed-images nodes-test-mc --routing-subnet ${SUBNET}`;
    const run = await execAsync(NODE1.name, command, { timeoutMs: 300_000 });
    if (run.status !== 0) throw new Error(`install: ${run.out}`);
    await until("node1 online", async () => (await nodes.nodeState(nodeId))?.online === true, 90_000);
  }, 40 * 60_000);

  afterAll(async () => {
    await panel?.stop();
    presence?.forgetAll();
    outbox?.dropAll();
    if (harness) {
      exec(
        NODE1.name,
        [
          "docker rm -f aethera-mc-p1-ghost aethera-runner-old aethera-runner-update aethera-runner-update-version >/dev/null 2>&1",
          "docker ps -aq --filter label=aethera.type | xargs -r docker rm -f >/dev/null 2>&1",
          "docker network ls -q --filter label=aethera.type=route-net | xargs -r docker network rm >/dev/null 2>&1",
          "docker network ls -q --filter label=aethera.type=router-net | xargs -r docker network rm >/dev/null 2>&1",
          "true",
        ].join("; "),
      );
      resetNode1();
    }
    await mongoose.disconnect();
    await mongo?.stop();
  }, 180_000);

  it("routes two servers of two projects through 25565; an unknown name and a container name are closed", async () => {
    expect(inspect("aethera-runner")!.Config.Env).toContain(`AETHERA_ROUTING_SUBNET=${SUBNET}`);
    routes = [
      { name: "alpha", server: alpha },
      { name: "bravo", server: bravo },
    ];
    // The router first, with no server yet. Its image is not on node1 (an earlier run's is
    // removed): node1 pulls it from Docker Hub, through the orchestrator's pull as every image (#92).
    exec(NODE1.name, "docker images -q itzg/mc-router | sort -u | xargs -r docker rmi -f >/dev/null 2>&1; true");
    expect(inNode1("docker images -q itzg/mc-router")).toBe("");
    const empty = await apply();
    expect(empty).toMatchObject({ router: "running", current: true, networks: 0 });
    expect(router().Config.Image).toBe(ROUTER_IMAGE);
    expect(empty.routes).toEqual([
      { name: "alpha", live: false, reason: "no-container" },
      { name: "bravo", live: false, reason: "no-container" },
    ]);

    await host().containers.deploy(alpha, standIn("alpha", 25566, "paper"));
    await host().containers.deploy(bravo, standIn("bravo", 25567, "none"));
    const state = await apply();
    expect(state).toMatchObject({ router: "running", current: true, networks: 2 });
    expect(state.routes).toEqual([
      { name: "alpha", live: true },
      { name: "bravo", live: true },
    ]);
    // Each project its own network from the node's range, the router at .2 on each.
    const on = router().NetworkSettings.Networks;
    expect(on["aethera-route-p1"]?.IPAddress).toMatch(/^10\.213\.\d{1,3}\.2$/);
    expect(on["aethera-route-p2"]?.IPAddress).toMatch(/^10\.213\.\d{1,3}\.2$/);
    // The router on its own network and the projects' ones, never on aethera-net or bridge.
    expect(Object.keys(on).sort()).toEqual(["aethera-route-p1", "aethera-route-p2", "aethera-router-net"]);
    // Each server on its project's network only: Docker added no bridge and no aethera-net.
    expect(Object.keys(inspect("aethera-mc-p1-alpha")!.NetworkSettings.Networks)).toEqual(["aethera-route-p1"]);
    expect(Object.keys(inspect("aethera-mc-p2-bravo")!.NetworkSettings.Networks)).toEqual(["aethera-route-p2"]);
    // So a server of p1 cannot reach one of p2, which answers on its own address.
    const bravoAddress = inspect("aethera-mc-p2-bravo")!.NetworkSettings.Networks["aethera-route-p2"].IPAddress;
    const fromBravo = inNode1(`docker exec aethera-mc-p2-bravo node /client.mjs ${bravoAddress} 25567 bravo.${DOMAIN}`);
    expect(fromBravo).toMatch(/^\{/);
    const fromAlpha = inNode1(`docker exec aethera-mc-p1-alpha node /client.mjs ${bravoAddress} 25567 bravo.${DOMAIN}`);
    expect(fromAlpha).toMatch(/^(closed|timeout)$/);
    // Only the paper server got Paper's PROXY switch in its folder.
    expect(inNode1(`cat ${DATA}/p1-alpha/config/paper-global.yml`)).toBe("proxies:\n  proxy-protocol: true");
    expect(inNode1(`test -e ${DATA}/p2-bravo/config/paper-global.yml && echo there || echo none`)).toBe("none");
    // The servers publish no port: 25565 on node1 is the router's.
    expect(inNode1("docker port aethera-mc-p1-alpha; docker port aethera-mc-p2-bravo")).toBe("");

    const first = await answerOf("alpha");
    expect(first).toMatchObject({ name: "alpha", proxy: true });
    expect(first.source).toMatch(IPV4);
    expect(first.source).not.toBe(on["aethera-route-p1"].IPAddress);
    clientAddress = first.source!;
    expect(await answerOf("bravo")).toEqual({ name: "bravo", proxy: false, source: null });

    expect(await client(`nobody.${DOMAIN}`)).toBe("closed");
    expect(await client("aethera-mc-p1-alpha")).toBe("closed");
  }, 15 * 60_000);

  it("lets a third project's server join without a router restart", async () => {
    const before = router();
    routes = [...routes, { name: "charlie", server: charlie }];
    await host().containers.deploy(charlie, standIn("charlie", 25568, "none"));
    const state = await apply();
    expect(state.networks).toBe(3);
    expect(state.routes.every((route) => route.live)).toBe(true);
    expect(Object.keys(inspect("aethera-mc-p3-charlie")!.NetworkSettings.Networks)).toEqual(["aethera-route-p3"]);
    expect(Object.keys(router().NetworkSettings.Networks).sort()).toEqual([
      "aethera-route-p1",
      "aethera-route-p2",
      "aethera-route-p3",
      "aethera-router-net",
    ]);

    expect(await answerOf("charlie")).toEqual({ name: "charlie", proxy: false, source: null });
    expect(await answerOf("alpha")).toMatchObject({ name: "alpha", proxy: true });
    expect(router()).toMatchObject({ Id: before.Id, State: { Running: true, StartedAt: before.State.StartedAt } });
  }, 5 * 60_000);

  it("keeps a held connection through a rename's reload", async () => {
    const before = router();
    // Long enough for the rename's order to come and go on a slow Docker.
    const held = heldClient(`alpha.${DOMAIN}`, 8_000);
    const first = await held.first;
    expect(first).toMatch(/^\{/);
    expect(JSON.parse(first)).toMatchObject({ name: "alpha", proxy: true });

    routes = routes.map((route) => (route.server === alpha ? { ...route, name: "alpha2" } : route));
    const state = await apply();
    expect(state.routes).toContainEqual({ name: "alpha2", live: true });
    expect(held.ended(), "the held connection ended before the rename was applied").toBe(false);
    expect(await held.rest).toBe("pong");

    expect(await client(`alpha.${DOMAIN}`)).toBe("closed");
    expect(await answerOf("alpha2")).toMatchObject({ name: "alpha", proxy: true });
    expect(router().State.StartedAt).toBe(before.State.StartedAt);
  }, 5 * 60_000);

  it("leaves out a route to a container that is no server, and says not-a-server", async () => {
    const started = exec(
      NODE1.name,
      "docker run -d --name aethera-mc-p1-ghost --network aethera-route-p1 alpine:3.20 sleep 3600",
      { timeoutMs: 300_000 },
    );
    expect(started.status, started.out).toBe(0);
    routes = [...routes, { name: "ghost", server: ghost }];
    const state = await apply();
    expect(state.routes).toContainEqual({ name: "ghost", live: false, reason: "not-a-server" });
    expect(state.routes.filter((route) => route.live).map((route) => route.name).sort()).toEqual(["alpha2", "bravo", "charlie"]);
    const file = inNode1(`cat ${DATA}/.aethera-router/routes/routes.json`);
    expect(file).toContain(`alpha2.${DOMAIN}`);
    expect(file).not.toContain("ghost");

    expect(await client(`ghost.${DOMAIN}`)).toBe("closed");
    expect(await answerOf("bravo")).toEqual({ name: "bravo", proxy: false, source: null });

    exec(NODE1.name, "docker rm -f aethera-mc-p1-ghost >/dev/null 2>&1; true");
    routes = routes.filter((route) => route.name !== "ghost");
    expect((await apply()).routes.every((route) => route.live)).toBe(true);
  }, 10 * 60_000);

  it("still routes after docker restart nodes-test-node1", async () => {
    const before = router();
    let reconnected = false;
    const stopWatching = presence.onNodeConnected((id) => {
      if (id === nodeId) reconnected = true;
    });
    try {
      const restarted = docker(["restart", "-t", "30", NODE1.name], { timeoutMs: 180_000 });
      expect(restarted.status, restarted.out).toBe(0);
      await until("Docker in node1", () => exec(NODE1.name, "docker info >/dev/null 2>&1").status === 0, 120_000);
      await until("the runner back at the panel", () => reconnected, 180_000);
    } finally {
      stopWatching();
    }

    expect(await answerOf("alpha2")).toEqual({ name: "alpha", proxy: true, source: clientAddress });
    expect(await answerOf("bravo")).toEqual({ name: "bravo", proxy: false, source: null });
    expect(await answerOf("charlie")).toEqual({ name: "charlie", proxy: false, source: null });
    // The same router, started again by Docker with node1: not made anew.
    const after = router();
    expect(after.Id).toBe(before.Id);
    expect(after.State.Running).toBe(true);
    const state = await host().routing.status();
    expect(state).toMatchObject({ router: "running", current: true, networks: 3 });
    expect(state.routes.map((route) => route.name).sort()).toEqual(["alpha2", "bravo", "charlie"]);
    expect(state.routes.every((route) => route.live)).toBe(true);
  }, 10 * 60_000);

  it("still routes after a runner update, and the router did not restart", async () => {
    const before = router();
    const next = buildNextImage();

    // The panel of the next build: the node's runner is one update behind.
    process.env.AETHERA_RUNNER_IMAGE = next;
    await until(
      "runner flagged",
      async () => (await nodes.listNodes()).find((n) => n.id === nodeId)?.runnerSupport === "update",
      90_000,
    );
    await updates.startRunnerUpdate(nodeId, admin);
    await until(
      "update done",
      async () => {
        const node = await NodeModel.findById(nodeId).lean();
        return !node?.update && node?.runnerImage?.endsWith(next.split("@")[1]) === true;
      },
      300_000,
    );

    const runner = inspect("aethera-runner")!;
    expect(runner.Config.Image.split("@")[1]).toBe(next.split("@")[1]);
    // The new runner keeps the old one's settings, the range among them.
    expect(runner.Config.Env).toContain(`AETHERA_ROUTING_SUBNET=${SUBNET}`);
    expect(router()).toMatchObject({ Id: before.Id, State: { Running: true, StartedAt: before.State.StartedAt } });

    expect(await answerOf("alpha2")).toEqual({ name: "alpha", proxy: true, source: clientAddress });
    expect(await answerOf("bravo")).toEqual({ name: "bravo", proxy: false, source: null });
    expect(await answerOf("charlie")).toEqual({ name: "charlie", proxy: false, source: null });
    const state = await host().routing.status();
    expect(state).toMatchObject({ router: "running", current: true });
    expect(state.routes.every((route) => route.live)).toBe(true);
  }, 30 * 60_000);

  // Before the uninstall below: it needs the runner.
  it.skipIf(!ITZG)(
    "starts a routed Paper 1.21.1 with only the minimal paper-global.yml and names the client's address",
    async () => {
      routes = [...routes, { name: "paper", server: paper }];
      await host().containers.deploy(paper, {
        preset: "minecraft",
        image: "itzg/minecraft-server",
        tag: "java21",
        env: { EULA: "TRUE", TYPE: "PAPER", VERSION: "1.21.1", USES_PROXY_PROTOCOL: "true" },
        restartPolicy: "unless-stopped",
        routing: { proxy: "paper" },
      });
      // Paper is still being downloaded: the file is the PROXY switch alone.
      expect(inNode1(`cat ${DATA}/p4-paper/config/paper-global.yml`)).toBe("proxies:\n  proxy-protocol: true");
      expect((await apply()).routes).toContainEqual({ name: "paper", live: true });

      let status = "";
      await until(
        "Paper answers a status through the router",
        async () => (status = await client(`paper.${DOMAIN}`, "--status")).startsWith("{"),
        15 * 60_000,
      );
      const answer = JSON.parse(status) as { version?: { name?: string } };
      expect(answer).toHaveProperty("version");
      expect(answer.version?.name).toContain("1.21.1");

      expect(await client(`paper.${DOMAIN}`, "--login", "probe")).toMatch(/^\d+$/);
      let logged = "";
      await until(
        "Paper logs the login",
        () => /probe \(\/\d{1,3}(\.\d{1,3}){3}:\d+\)/.test((logged = inNode1("docker logs aethera-mc-p4-paper 2>&1 | grep probe"))),
        60_000,
      );
      const address = /probe \(\/(\d{1,3}(?:\.\d{1,3}){3}):\d+\)/.exec(logged)![1];
      expect(address).toBe(clientAddress);
      expect(address).not.toBe(router().NetworkSettings.Networks["aethera-route-p4"].IPAddress);
      // Paper filled in the rest of its file, and kept the switch.
      // The proxies block alone: Paper puts bungee-cord before proxy-protocol.
      const proxies = inNode1(
        `awk '/^proxies:/{p=1;next} /^[^ #]/{p=0} p' ${DATA}/p4-paper/config/paper-global.yml`,
      );
      expect(proxies.split("\n")).toContain("  proxy-protocol: true");
      // Paper owns its config folder, so it could write the rest of it.
      expect(inNode1(`stat -c '%u:%g' ${DATA}/p4-paper/config ${DATA}/p4-paper/config/paper-global.yml`)).toBe(
        "1000:1000\n1000:1000",
      );
    },
    25 * 60_000,
  );

  it("--uninstall leaves no router and no routing network", async () => {
    const removed = await nodes.removeNode(nodeId, admin, { leaveData: false });
    const run = await execAsync(NODE1.name, `${removed.uninstall} --yes`, { timeoutMs: 300_000 });
    expect(run.status, run.out).toBe(0);
    expect(inspect("aethera-runner")).toBeNull();
    expect(inspect("aethera-router")).toBeNull();
    expect(inNode1("docker ps -aq --filter label=aethera.type=minecraft")).toBe("");
    expect(inNode1("docker network ls -q --filter label=aethera.type=route-net")).toBe("");
    expect(inNode1("docker network ls -q --filter label=aethera.type=router-net")).toBe("");
  }, 10 * 60_000);
});
