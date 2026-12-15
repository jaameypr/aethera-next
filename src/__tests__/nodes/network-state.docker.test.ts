import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import type { NetworkServiceState, NetworkState } from "@/lib/networks/state-types";
import { exec } from "./harness/harness";

// A network's live state (#58) against a real CloudNet: a proxy, a static and
// a rotating service, each through its phases, with the Bridge module and
// without it.
//
// They need a network that is already there: the panel's database (the
// MONGODB_URI of this process) and its nodes' connections in this process, a
// network in it with one connected CloudNet node on a machine of the harness,
// the Bridge module on, and the tasks Proxy (Velocity), Survival (static,
// autoDeleteOnStop off) and Lobby (Paper, not static), each with
// minServiceCount 0 and none of their services there.
// network-live.docker.test.ts makes that network and runs these rows on it:
//
//   NODES_TEST_LIVE=1 npx vitest run src/__tests__/nodes/network-live.docker.test.ts -t "live state"
//
// In a process that has such a network by other means:
// NODES_TEST_STATE=1 NODES_TEST_STATE_NETWORK=<network id> NODES_TEST_STATE_MACHINE=<container>.

const ENABLED = process.env.NODES_TEST_STATE === "1";
/** Known once the network is there, which is after this file was read. */
let NETWORK = "";
let MACHINE = "";
const BRIDGE = "/opt/cloudnet/modules/CloudNet-Bridge.jar";
const ASIDE = "/root/CloudNet-Bridge.jar";
const MINUTE = 60_000;

let states: typeof import("@/lib/networks/network-state");
let client: typeof import("@/lib/networks/cloudnet-client");
let node: string;
let stop: (() => void) | null = null;
/** Each phase a service was seen in since the last look(), in order, each change once. */
const phases = new Map<string, string[]>();
let latest: NetworkState | null = null;

function look(): void {
  phases.clear();
  stop?.();
  stop = states.watchNetworkState(NETWORK, (state) => {
    latest = state;
    for (const { name, phase } of state.services) {
      const seen = phases.get(name) ?? [];
      if (seen.at(-1) !== phase) phases.set(name, [...seen, phase]);
    }
  });
}

async function until(what: string, check: () => boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify({ phases: [...phases], problem: latest?.problem })}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const service = (name: string): NetworkServiceState | undefined => latest?.services.find((one) => one.name === name);
const inPhase = (name: string, phase: string, timeoutMs = 3 * MINUTE) =>
  until(`${name} to be ${phase}`, () => service(name)?.phase === phase, timeoutMs);

/** Without the Bridge a server is "running" from its connection on, long before it has booted: its own log says when. */
const booted = (...folders: string[]) =>
  until(`${folders} to have booted`, () => folders.every((folder) => exec(MACHINE, `grep -q 'Done (' /opt/cloudnet/${folder}/logs/latest.log`).status === 0), 3 * MINUTE);

/** As root on the machine: takes the Bridge module out or puts it back, which needs CloudNet to start anew. */
async function bridge(on: boolean): Promise<void> {
  const [from, to] = on ? [ASIDE, BRIDGE] : [BRIDGE, ASIDE];
  const run = exec(MACHINE, `systemctl stop cloudnet && mv ${from} ${to} && systemctl start cloudnet`, { timeoutMs: 3 * MINUTE });
  expect(run.status, run.out).toBe(0);
  await until(`the state with bridge ${on}`, () => latest?.bridge === on && latest.problem === null, 4 * MINUTE);
}

describe.skipIf(!ENABLED)("the live state of a network, against a real CloudNet", () => {
  beforeAll(async () => {
    NETWORK = process.env.NODES_TEST_STATE_NETWORK ?? "";
    MACHINE = process.env.NODES_TEST_STATE_MACHINE ?? "";
    expect(NETWORK && MACHINE, "NODES_TEST_STATE_NETWORK and _MACHINE are needed").toBeTruthy();
    await (await import("@/lib/db/connection")).connectDB();
    states = await import("@/lib/networks/network-state");
    client = await import("@/lib/networks/cloudnet-client");
    look();
    await until("the first state", () => latest !== null && latest.readAt !== null, MINUTE);
    const connected = latest!.nodes.find((one) => one.connected);
    if (!connected) throw new Error("No node of the network is connected");
    node = connected.id;
  }, 2 * MINUTE);

  afterAll(async () => {
    stop?.();
    states?.forgetNetworkStates();
    if (process.env.NODES_TEST_LIVE !== "1") await mongoose.disconnect();
  });

  it("S1: the node with its machine's numbers, and the three tasks", () => {
    expect(latest).toMatchObject({ stale: false, problem: null, bridge: true, players: [] });
    const one = latest!.nodes.find((n) => n.id === node)!;
    expect(one).toMatchObject({ connected: true, cloudnetAlive: true, draining: false, cloudnetNode: expect.any(String) });
    expect(one.host?.memory?.totalBytes).toBeGreaterThan(0);
    expect(latest!.tasks.map((task) => [task.name, task.kind, task.static])).toEqual([
      ["Lobby", "server", false],
      ["Proxy", "proxy", false],
      ["Survival", "server", true],
    ]);
  });

  it("S2: a proxy, a static and a rotating service go from starting to running", async () => {
    look();
    for (const task of ["Proxy", "Survival", "Lobby"]) await client.cloudnetCommand(node, `create by ${task} 1 --start`);
    for (const name of ["Proxy-1", "Survival-1", "Lobby-1"]) {
      await inPhase(name, "running");
      expect(phases.get(name)).toEqual(["starting", "running"]);
      const one = service(name)!;
      expect(one).toMatchObject({ nodeId: node, static: name === "Survival-1", players: 0 });
      expect(one.startedAt).toBeGreaterThan(Date.now() - 10 * MINUTE);
      expect(one.memory?.usedBytes).toBeGreaterThan(0);
    }
    expect(service("Proxy-1")!.kind).toBe("proxy");
  }, 8 * MINUTE);

  it("S3: the static one is stopped when it stops, and starts again from there; the rotating one is gone", async () => {
    look();
    await client.cloudnetCommand(node, "service Survival-1 stop");
    await inPhase("Survival-1", "stopped", MINUTE);
    // What it said last (Online, its players) is still in CloudNet's answer.
    expect(service("Survival-1")).toMatchObject({ players: null, startedAt: null, memory: null });
    await client.cloudnetCommand(node, "service Survival-1 start");
    await inPhase("Survival-1", "running");
    // "running" may show first: the last poll before the stop. "stopped" again: CloudNet had not started it yet.
    expect(phases.get("Survival-1")!.slice(-3)).toEqual(["stopped", "starting", "running"]);

    await client.cloudnetCommand(node, "service Lobby-1 stop");
    await until("Lobby-1 to be gone", () => service("Lobby-1") === undefined, MINUTE);
    expect(latest!.problem).toBeNull();
  }, 6 * MINUTE);

  it("S3b: one that ends by its own command is seen to end, and not to start, until its process is gone", async () => {
    const { serviceNow } = await import("@/lib/networks/service-client");
    const { uniqueId } = service("Survival-1")!;
    const seen: string[] = [];
    await client.cloudnetCommand(node, "service Survival-1 command stop");
    for (const end = Date.now() + MINUTE; seen.at(-1) !== "stopped" && Date.now() < end; ) {
      const { phase } = await serviceNow(node, uniqueId);
      if (seen.at(-1) !== phase) seen.push(phase);
    }
    expect(seen).toEqual(["running", "stopping", "stopped"]);
    await inPhase("Survival-1", "stopped", MINUTE);
    await client.cloudnetCommand(node, "service Survival-1 start");
    await inPhase("Survival-1", "running");
  }, 6 * MINUTE);

  it("S4: while a stop holds CloudNet's REST API, the network is slow, never away", async () => {
    let wasStale = false;
    const watching = states.watchNetworkState(NETWORK, (state) => {
      wasStale ||= state.stale || state.nodes.some((one) => !one.connected);
    });
    await client.cloudnetCommand(node, "service Survival-1 stop");
    await inPhase("Survival-1", "stopped", MINUTE);
    watching();
    expect(wasStale).toBe(false);
  }, 2 * MINUTE);

  it("S5: without the Bridge module it knows the lifecycle only: no players, no rounds", async () => {
    await bridge(false);
    expect(latest!.players).toBeNull();
    // A CloudNet that starts anew lists no service, also none it keeps.
    expect(latest!.services).toEqual([]);
    look();
    for (const task of ["Proxy", "Survival", "Lobby"]) await client.cloudnetCommand(node, `create by ${task} 1 --start`);
    for (const name of ["Proxy-1", "Survival-1", "Lobby-1"]) {
      await inPhase(name, "running", 2 * MINUTE);
      expect(service(name)).toMatchObject({ players: null, maxPlayers: null, motd: null, cpuPercent: null, memory: null });
    }
    // CloudNet answers a stop when it is done, and one of a server that still boots waits for the boot.
    await booted("local/services/Survival-1", "temp/services/Lobby-1_*");
    await client.cloudnetCommand(node, "service Survival-1 stop");
    await inPhase("Survival-1", "stopped", MINUTE);
  }, 12 * MINUTE);

  it("S6: and with it again, players are known again", async () => {
    await bridge(true);
    expect(latest!.players).toEqual([]);
  }, 8 * MINUTE);
});
