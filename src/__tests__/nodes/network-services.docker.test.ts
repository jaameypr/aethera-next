import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import type { NetworkAccess } from "@/lib/networks/network-access";
import type { ServiceChange } from "@/lib/networks/service-changes";
import type { ServiceView } from "@/lib/networks/service-types";
import { SERVICE_LOG_LINES } from "@/lib/nodes/install-cloudnet";
import { exec } from "./harness/harness";

// The services of a network (#59) against a real CloudNet: the log and the
// console of a proxy, a static and a rotating service, and their stop, start
// and restart.
//
// They need what network-state.docker.test.ts needs: the panel's database
// (the MONGODB_URI of this process) and its nodes' connections in this
// process, a network in it with one connected CloudNet node on a machine of
// the harness, and the tasks Proxy (Velocity), Survival (static,
// autoDeleteOnStop off) and Lobby (Paper, not static), each with
// minServiceCount 0 and none of their services there.
// network-live.docker.test.ts makes that network and runs these rows on it:
//
//   NODES_TEST_LIVE=1 npx vitest run src/__tests__/nodes/network-live.docker.test.ts -t "the services of a network"
//
// In a process that has such a network by other means:
// NODES_TEST_SERVICES=1 NODES_TEST_STATE_NETWORK=<network id> NODES_TEST_STATE_MACHINE=<container>.

const ENABLED = process.env.NODES_TEST_SERVICES === "1";
/** Known once the network is there, which is after this file was read. */
let NETWORK = "";
let MACHINE = "";
const NAMES = ["Proxy-1", "Survival-1", "Lobby-1"];
/** A file of the static service: it must be there after everything. */
const KEPT = "/opt/cloudnet/local/services/Survival-1/kept.txt";
const MINUTE = 60_000;

let access: NetworkAccess;
let owner: string;
let node: string;
let client: typeof import("@/lib/networks/cloudnet-client");
let view: typeof import("@/lib/networks/service-view");
let control: typeof import("@/lib/networks/service-control");
let services: typeof import("@/lib/networks/service-console");
let states: typeof import("@/lib/networks/network-state");
let stops: typeof import("@/lib/networks/service-stops");
let feed: typeof import("@/lib/networks/console-feed");
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;

async function until<T>(what: string, look: () => Promise<T | false | null | undefined>, timeoutMs: number): Promise<T> {
  for (const end = Date.now() + timeoutMs; ; ) {
    const found = await look();
    if (found) return found;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const seen = async (name: string): Promise<ServiceView | null> => (await view.networkServiceView(access, name)).service;
const inPhase = (name: string, phase: string, timeoutMs = 3 * MINUTE) =>
  until(`${name} to be ${phase}`, async () => {
    const service = await seen(name);
    return service?.phase === phase && !service.stopping && service;
  }, timeoutMs);
const change = (name: string, action: ServiceChange) => control.changeNetworkService(access, owner, name, action);
const create = (task: string) => client.cloudnetCommand(node, `create by ${task} 1 --start`);

/** The newest entry of the network's log for this service, once its end is known. */
const ended = (name: string) =>
  until(`the end of ${name}'s entry`, async () => {
    const entry = await ProjectLogModel.findOne({ action: /^NETWORK_SERVICE_(START|STOP|RESTART)/, "details.service": name }).sort({ _id: -1 }).lean();
    const details = entry?.details as { result?: string } | undefined;
    return details && details.result !== "requested" && { action: String(entry!.action), ...details };
  }, 2 * MINUTE);

describe.skipIf(!ENABLED)("the services of a network, against a real CloudNet", () => {
  beforeAll(async () => {
    NETWORK = process.env.NODES_TEST_STATE_NETWORK ?? "";
    MACHINE = process.env.NODES_TEST_STATE_MACHINE ?? "";
    expect(NETWORK && MACHINE, "NODES_TEST_STATE_NETWORK and _MACHINE are needed").toBeTruthy();
    await (await import("@/lib/db/connection")).connectDB();
    client = await import("@/lib/networks/cloudnet-client");
    view = await import("@/lib/networks/service-view");
    control = await import("@/lib/networks/service-control");
    services = await import("@/lib/networks/service-console");
    states = await import("@/lib/networks/network-state");
    stops = await import("@/lib/networks/service-stops");
    feed = await import("@/lib/networks/console-feed");
    ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
    const { NetworkModel } = await import("@/lib/db/models/network");
    const network = await NetworkModel.findById(NETWORK).lean();
    owner = String(network?.owner);
    access = (await (await import("@/lib/networks/network-access")).assertStillHolding(NETWORK, owner, "network.services"));
    const connected = (await states.getNetworkState(NETWORK)).nodes.find((one) => one.connected);
    if (!connected) throw new Error("No node of the network is connected");
    node = connected.id;
    for (const task of ["Proxy", "Survival", "Lobby"]) await create(task);
    for (const name of NAMES) await inPhase(name, "running");
    expect(exec(MACHINE, `echo kept > ${KEPT}`).status).toBe(0);
  }, 12 * MINUTE);

  afterAll(async () => {
    feed?.forgetConsoleFeeds();
    stops?.forgetServiceStops();
    states?.forgetNetworkStates();
    if (process.env.NODES_TEST_LIVE !== "1") await mongoose.disconnect();
  });

  it.each([
    ["Proxy-1", "glist"],
    ["Survival-1", "list"],
    ["Lobby-1", "list"],
  ])("V1: the log of %s, and its answer to a command in its live log", async (name, command) => {
    const before = await services.networkServiceLog(access, name);
    expect(before.length).toBeGreaterThan(0);
    expect(before.length).toBeLessThanOrEqual(SERVICE_LOG_LINES);
    // All of its start is there: the first word is Java's own, about the wrapper's agent.
    if (name !== "Proxy-1") expect(before[0]).toMatch(/^OpenJDK .*Sharing is only supported/);
    const live: string[] = [];
    const found = await services.findService(access, name);
    const leave = feed.subscribeFeed(`test:${name}`, services.serviceReader(NETWORK, found), (event) => {
      if (event.type === "lines") live.push(...event.lines);
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(await services.runServiceCommand(access, owner, name, command)).toEqual({ outcome: "sent" });
      await until(`${name}'s answer`, async () => live.some((line) => /player/i.test(line)), 20_000);
    } finally {
      leave();
    }
    // Neither its colours nor a control character gets through.
    for (const line of live) expect(line).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
  }, MINUTE);

  it("V1: the log holds 256 lines, not the 65 CloudNet keeps of itself, and then the last ones", async () => {
    for (let i = 0; i < SERVICE_LOG_LINES; i++) await client.cloudnetCommand(node, `service Lobby-1 command say line ${i}`);
    const lines = await until("the last line", async () => {
      const now = await services.networkServiceLog(access, "Lobby-1");
      return now.at(-1)?.endsWith(`line ${SERVICE_LOG_LINES - 1}`) && now;
    }, 20_000);
    expect(lines).toHaveLength(SERVICE_LOG_LINES);
    // Not always line 0: the server may have said something of its own in between.
    expect(lines[0]).toMatch(/line \d$/);
  }, 2 * MINUTE);

  it("V2: CloudNet's own command is taken by no service's console", async () => {
    for (const name of NAMES) {
      await expect(services.runServiceCommand(access, owner, name, "cloudnet tasks")).rejects.toMatchObject({ code: "COMMAND_REFUSED" });
    }
  });

  it("V3: a static service stops by its own command while CloudNet goes on answering, and starts again with its files", async () => {
    expect(await change("Survival-1", "stop")).toEqual({ outcome: "stopping", name: "Survival-1" });
    states.forgetNetworkStates();
    expect((await seen("Survival-1"))?.stopping).toEqual({ restart: false, forced: false });
    const asked = Date.now();
    await services.networkServiceLog(access, "Lobby-1");
    expect(Date.now() - asked).toBeLessThan(2000);
    await inPhase("Survival-1", "stopped");
    expect(await ended("Survival-1")).toMatchObject({ action: "NETWORK_SERVICE_STOPPED" });
    expect((await ended("Survival-1")).result).toBeUndefined();
    await expect(services.runServiceCommand(access, owner, "Survival-1", "list")).rejects.toMatchObject({ code: "SERVICE_NOT_RUNNING" });

    expect(await change("Survival-1", "start")).toEqual({ outcome: "done", name: "Survival-1" });
    await inPhase("Survival-1", "running");
    expect(exec(MACHINE, `cat ${KEPT}`).out).toContain("kept");
  }, 8 * MINUTE);

  it("V4: a restart of a static service brings the same one back, with its files", async () => {
    const before = (await seen("Survival-1"))!;
    expect(await change("Survival-1", "restart")).toEqual({ outcome: "stopping", name: "Survival-1" });
    const after = await until("the new start", async () => {
      const now = await seen("Survival-1");
      return now?.phase === "running" && !now.stopping && now.startedAt !== before.startedAt && now;
    }, 4 * MINUTE);
    expect(after.uniqueId).toBe(before.uniqueId);
    expect(await ended("Survival-1")).toMatchObject({ action: "NETWORK_SERVICE_RESTARTED" });
    expect(exec(MACHINE, `cat ${KEPT}`).out).toContain("kept");
  }, 8 * MINUTE);

  it.each(["Lobby-1", "Proxy-1"])("V5: %s cannot be restarted, as CloudNet deletes it, and is gone after its stop", async (name) => {
    await expect(change(name, "restart")).rejects.toMatchObject({ code: "SERVICE_NO_RESTART" });
    expect((await change(name, "stop")).outcome).toBe("stopping");
    await until(`${name} to be gone`, async () => (await seen(name)) === null, 2 * MINUTE);
    expect((await ended(name)).result).toBeUndefined();
    await expect(services.networkServiceLog(access, name)).rejects.toMatchObject({ code: "SERVICE_GONE" });
  }, 4 * MINUTE);

  it("V6: one that still boots takes no command, and is ended by force", async () => {
    await create("Lobby");
    await until("Lobby-1 to be there", async () => (await seen("Lobby-1")) !== null, MINUTE);
    const stop = await change("Lobby-1", "stop").catch((err: { code?: string }) => err.code);
    // Its wrapper may have connected by now: then its command waits for it.
    if (stop !== "SERVICE_NO_STOP_COMMAND") expect(stop).toMatchObject({ outcome: "stopping" });
    expect(["done", "stopping"]).toContain((await change("Lobby-1", "force")).outcome);
    await until("Lobby-1 to be gone", async () => (await seen("Lobby-1")) === null, 2 * MINUTE);
  }, 5 * MINUTE);

  it("V7: after a restart of CloudNet the static service is still in the list, and a start makes it again with its files", async () => {
    const run = exec(MACHINE, "systemctl restart cloudnet", { timeoutMs: 3 * MINUTE });
    expect(run.status, run.out).toBe(0);
    const left = await until("CloudNet's empty list", async () => {
      const now = await seen("Survival-1").catch(() => null);
      return now && !now.listed && now.phase === "stopped" && now;
    }, 4 * MINUTE);
    expect(left.next).toBe("Survival-1");
    expect(await change("Survival-1", "start")).toEqual({ outcome: "done", name: "Survival-1" });
    await inPhase("Survival-1", "running");
    expect(exec(MACHINE, `cat ${KEPT}`).out).toContain("kept");
  }, 10 * MINUTE);
});
