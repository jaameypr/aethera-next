import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// The restart itself and the server's console have their own tests; here they
// only record what the plan asks of them.
const mockSend = vi.fn(async (_serverId: string, _command: string) => {});
const mockRestart = vi.fn(async (_serverId: string, _actorId: string) => {});
const mockRecreate = vi.fn(async (_serverId: string, _actorId: string, _opts?: unknown) => {});
vi.mock("@/lib/services/server.service", () => ({
  sendConsoleCommand: (serverId: string, command: string) => mockSend(serverId, command),
  beginRestartServer: (serverId: string, actorId: string) => mockRestart(serverId, actorId),
  beginRecreateServer: (serverId: string, actorId: string, opts?: unknown) =>
    mockRecreate(serverId, actorId, opts),
}));

import {
  announcementText,
  cleanMessage,
  countdownMarks,
  formatPlanTime,
} from "@/lib/servers/restart-plan";

let svc: typeof import("@/lib/services/scheduled-restart.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;

let mongo: MongoMemoryServer;
let counter = 0;
/** Owns the project the servers are in. */
const OWNER = new mongoose.Types.ObjectId().toString();
/** Was given access to the server: what they may do is in its access list. */
const ACTOR = new mongoose.Types.ObjectId().toString();
const MINUTE = 60_000;

const MAY_RESTART = ["server.start"];
const MAY_RESTART_AND_USE_CONSOLE = ["server.start", "server.console"];

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();

  svc = await import("@/lib/services/scheduled-restart.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  await (await import("@/lib/db/connection")).connectDB();

  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.create({ name: "Proj", key: "proj", owner: OWNER });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  vi.clearAllMocks();
});

afterEach(() => {
  svc.stopScheduledRestarts();
});

async function seedServer(
  status: "running" | "stopped" = "running",
  plan?: { at: Date; hard?: boolean; announce?: boolean; message?: string },
  actorMay: string[] = MAY_RESTART_AND_USE_CONSOLE,
) {
  const server = await ServerModel.create({
    name: "MC",
    projectKey: "proj",
    identifier: `mc-${++counter}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    status,
    access: [{ userId: ACTOR, permissions: actorMay }],
    ...(status === "running" ? { containerId: "c-1" } : {}),
    ...(plan
      ? {
          scheduledRestart: {
            hard: false,
            announce: false,
            locale: "en",
            createdBy: ACTOR,
            ...plan,
          },
        }
      : {}),
  });
  return String(server._id);
}

const storedPlan = async (serverId: string) =>
  (await ServerModel.findById(serverId).lean())?.scheduledRestart;

/** What the project's activity says of the server's planned restarts that were dropped. */
async function droppedInLog(serverId: string) {
  const { ProjectLogModel } = await import("@/lib/db/models/project-log");
  return (await ProjectLogModel.find({ action: "SERVER_RESTART_DROPPED", "details.serverId": serverId }).lean()).map(
    (entry) => ({ projectKey: entry.projectKey, actor: String(entry.actor), details: entry.details }),
  );
}

/** Takes the actor off the server: they may do nothing on it any more. */
const removeActor = (serverId: string) =>
  ServerModel.updateOne({ _id: serverId }, { $set: { access: [] } });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------

describe("what players are told", () => {
  it("counts down 10 min, 5 min, 1 min and 10 s before the restart", () => {
    const now = 1_700_000_000_000;
    const at = now + 20 * MINUTE;

    expect(countdownMarks(at, now)).toEqual([
      { at: at - 600_000, secondsLeft: 600 },
      { at: at - 300_000, secondsLeft: 300 },
      { at: at - 60_000, secondsLeft: 60 },
      { at: at - 10_000, secondsLeft: 10 },
    ]);
  });

  it("leaves out the moments that have passed already", () => {
    const now = 1_700_000_000_000;

    expect(countdownMarks(now + 4 * MINUTE, now).map((mark) => mark.secondsLeft)).toEqual([60, 10]);
    expect(countdownMarks(now + 5_000, now)).toEqual([]);
  });

  it("is the time left in minutes, or in seconds when it is close", () => {
    expect(announcementText("en", 600)).toBe("Server restarts in 10 min.");
    expect(announcementText("en", 60)).toBe("Server restarts in 1 min.");
    expect(announcementText("en", 10)).toBe("Server restarts in 10 s.");
    expect(announcementText("en", 3 * 3600)).toBe("Server restarts in 3 h.");
  });

  it("carries the planner's message, in the planner's language", () => {
    expect(announcementText("en", 600, "Installing an update")).toBe(
      "Server restarts in 10 min: Installing an update",
    );
    expect(announcementText("de", 600, "Update wird eingespielt")).toBe(
      "Server startet in 10 min neu: Update wird eingespielt",
    );
  });

  it("is one harmless line, whatever was typed as the message", () => {
    // A line break would end the "say" and start a console command of its own.
    expect(cleanMessage("  Update\n/op hacker\r\n ")).toBe("Update /op hacker");
    expect(cleanMessage("tab\there\u0000")).toBe("tab here");
    expect(cleanMessage("   ")).toBeUndefined();
    expect(cleanMessage(42)).toBeUndefined();
    expect(cleanMessage("x".repeat(500))).toHaveLength(200);
  });
});

describe("the time of a plan, as the page shows it", () => {
  // A Friday afternoon, in whatever time zone the reader is in.
  const now = new Date(2026, 11, 4, 16, 0);

  it("is the time of day when the restart is today", () => {
    expect(formatPlanTime(new Date(2026, 11, 4, 20, 30), "de", now)).toBe("20:30");
  });

  it("names the day when the restart is on another one", () => {
    const text = formatPlanTime(new Date(2026, 11, 6, 3, 5), "de", now);

    expect(text).toMatch(/So/);
    expect(text).toMatch(/6\. Dez/);
    expect(text).toMatch(/03:05/);
  });

  it("is written the way the reader's language writes it", () => {
    expect(formatPlanTime(new Date(2026, 11, 4, 20, 30), "en", now)).toMatch(/^8:30\sPM$/);
  });
});

describe("planning a restart", () => {
  it("is stored with the server and told to the players at once", async () => {
    const serverId = await seedServer();
    const at = new Date(Date.now() + 30 * MINUTE);

    const plan = await svc.scheduleRestart(serverId, ACTOR, {
      at: at.toISOString(),
      hard: false,
      announce: true,
      message: "Installing an update",
    });

    expect(plan).toEqual({
      at: at.toISOString(),
      hard: false,
      announce: true,
      message: "Installing an update",
    });
    expect(await storedPlan(serverId)).toMatchObject({
      at,
      hard: false,
      announce: true,
      message: "Installing an update",
    });
    expect(String((await storedPlan(serverId))!.createdBy)).toBe(ACTOR);
    expect(mockSend).toHaveBeenCalledWith(
      serverId,
      "say Server restarts in 30 min: Installing an update",
    );
  });

  it("says nothing in the game unless that was asked for", async () => {
    const serverId = await seedServer();

    await svc.scheduleRestart(serverId, ACTOR, { inMinutes: 30, hard: true });

    expect(mockSend).not.toHaveBeenCalled();
    expect(await storedPlan(serverId)).toMatchObject({ hard: true, announce: false });
  });

  it("takes 'in so many minutes' instead of a time", async () => {
    const serverId = await seedServer();
    const before = Date.now();

    const plan = await svc.scheduleRestart(serverId, ACTOR, { inMinutes: 15 });

    const at = Date.parse(plan.at);
    expect(at).toBeGreaterThanOrEqual(before + 15 * MINUTE);
    expect(at).toBeLessThanOrEqual(Date.now() + 15 * MINUTE);
  });

  it("replaces the plan the server already has", async () => {
    const serverId = await seedServer();
    await svc.scheduleRestart(serverId, ACTOR, { inMinutes: 15 });

    const plan = await svc.scheduleRestart(serverId, ACTOR, { inMinutes: 45, hard: true });

    expect(await storedPlan(serverId)).toMatchObject({ at: new Date(plan.at), hard: true });
  });

  it("needs a running server", async () => {
    const serverId = await seedServer("stopped");

    await expect(svc.scheduleRestart(serverId, ACTOR, { inMinutes: 15 })).rejects.toThrow(
      /not running/i,
    );
    expect(await storedPlan(serverId)).toBeUndefined();
  });

  it.each([
    ["a time that has passed", () => ({ at: new Date(Date.now() - MINUTE).toISOString() })],
    ["a time more than a week ahead", () => ({ inMinutes: 8 * 24 * 60 })],
    ["something that is no time", () => ({ at: "tomorrow-ish" })],
    ["no time at all", () => ({})],
    ["less than a minute", () => ({ inMinutes: 0 })],
  ])("refuses %s", async (_what, input) => {
    const serverId = await seedServer();

    await expect(svc.scheduleRestart(serverId, ACTOR, input())).rejects.toThrow();
    expect(await storedPlan(serverId)).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("never lets the message carry a second console command", async () => {
    const serverId = await seedServer();

    await svc.scheduleRestart(serverId, ACTOR, {
      inMinutes: 30,
      announce: true,
      message: "Update\nop hacker",
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][1]).toBe("say Server restarts in 30 min: Update op hacker");
  });

  it("is still stored when the players could not be told", async () => {
    const serverId = await seedServer();
    mockSend.mockRejectedValueOnce(new Error("console is gone"));

    await svc.scheduleRestart(serverId, ACTOR, { inMinutes: 30, announce: true });

    expect(await storedPlan(serverId)).toBeDefined();
  });
});

describe("a message of the planner's own", () => {
  // Text of one's own in the game's chat is what the console is for. Whoever
  // may only restart the server gets the fixed announcement.
  it("is refused from someone who may not use the server's console", async () => {
    const serverId = await seedServer("running", undefined, MAY_RESTART);

    await expect(
      svc.scheduleRestart(serverId, ACTOR, {
        inMinutes: 30,
        announce: true,
        message: "Send your password to Steve",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(await storedPlan(serverId)).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("is not needed to announce a restart", async () => {
    const serverId = await seedServer("running", undefined, MAY_RESTART);

    await svc.scheduleRestart(serverId, ACTOR, { inMinutes: 30, announce: true });

    expect(mockSend).toHaveBeenCalledWith(serverId, "say Server restarts in 30 min.");
  });

  it("is taken from the owner of the project", async () => {
    const serverId = await seedServer();

    await svc.scheduleRestart(serverId, OWNER, {
      inMinutes: 30,
      announce: true,
      message: "Installing an update",
    });

    expect(mockSend).toHaveBeenCalledWith(
      serverId,
      "say Server restarts in 30 min: Installing an update",
    );
  });

  it("is left out of the countdown once its writer may not use the console any more", async () => {
    const serverId = await seedServer(
      "running",
      { at: new Date(Date.now() + 10_000 + 250), announce: true, message: "Update" },
      MAY_RESTART,
    );

    await svc.armScheduledRestarts();
    await wait(700);

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith(serverId, "say Server restarts in 10 s.");
  });
});

describe("cancelling a planned restart", () => {
  it("removes the plan, and tells the players who were told of it", async () => {
    const serverId = await seedServer();
    await svc.scheduleRestart(serverId, ACTOR, { inMinutes: 30, announce: true });
    mockSend.mockClear();

    await svc.cancelScheduledRestart(serverId);

    expect(await storedPlan(serverId)).toBeUndefined();
    expect(mockSend).toHaveBeenCalledWith(serverId, "say The planned restart was cancelled.");
  });

  it("is quiet about a plan the players never heard of", async () => {
    const serverId = await seedServer();
    await svc.scheduleRestart(serverId, ACTOR, { inMinutes: 30 });

    await svc.cancelScheduledRestart(serverId);

    expect(await storedPlan(serverId)).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("is fine when there is nothing to cancel", async () => {
    const serverId = await seedServer();

    await expect(svc.cancelScheduledRestart(serverId)).resolves.toBeUndefined();
  });
});

describe("when the time has come", () => {
  it("restarts the server in the planner's name and forgets the plan", async () => {
    const at = new Date(Date.now() + 1000);
    const serverId = await seedServer("running", { at });

    await svc.runScheduledRestart(serverId, at);

    expect(mockRestart).toHaveBeenCalledWith(serverId, ACTOR);
    expect(mockRecreate).not.toHaveBeenCalled();
    expect(await storedPlan(serverId)).toBeUndefined();
  });

  it("rebuilds the container for a hard restart, on the Minecraft version the server has", async () => {
    // Nobody is there to be asked whether to update.
    const at = new Date(Date.now() + 1000);
    const serverId = await seedServer("running", { at, hard: true });

    await svc.runScheduledRestart(serverId, at);

    expect(mockRecreate).toHaveBeenCalledWith(serverId, ACTOR, { versionAction: "keep" });
    expect(mockRestart).not.toHaveBeenCalled();
  });

  it("does nothing for a plan that was replaced since", async () => {
    const planned = new Date(Date.now() + 30 * MINUTE);
    const serverId = await seedServer("running", { at: planned });

    await svc.runScheduledRestart(serverId, new Date(Date.now() + 1000));

    expect(mockRestart).not.toHaveBeenCalled();
    expect((await storedPlan(serverId))?.at).toEqual(planned);
  });

  it("drops the plan of a server that is not running then", async () => {
    const at = new Date(Date.now() + 1000);
    const serverId = await seedServer("stopped", { at });

    await svc.runScheduledRestart(serverId, at);

    expect(mockRestart).not.toHaveBeenCalled();
    expect(await storedPlan(serverId)).toBeUndefined();
  });

  it("gives up, without failing, when the restart is refused", async () => {
    const at = new Date(Date.now() + 1000);
    const serverId = await seedServer("running", { at });
    mockRestart.mockRejectedValueOnce(new Error("a backup is in progress"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(svc.runScheduledRestart(serverId, at)).resolves.toBeUndefined();

    expect(await storedPlan(serverId)).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("a plan whose planner may no longer restart the server", () => {
  // A plan can wait for days. What its planner may do is what counts when
  // its time comes, not what they could do when they made it.
  it("is not carried out", async () => {
    const at = new Date(Date.now() + 1000);
    const serverId = await seedServer("running", { at });
    await removeActor(serverId);

    await svc.runScheduledRestart(serverId, at);

    expect(mockRestart).not.toHaveBeenCalled();
    expect(mockRecreate).not.toHaveBeenCalled();
    expect(await storedPlan(serverId)).toBeUndefined();
  });

  it("is not carried out as a hard restart either", async () => {
    const at = new Date(Date.now() + 1000);
    const serverId = await seedServer("running", { at, hard: true }, ["server.console"]);

    await svc.runScheduledRestart(serverId, at);

    expect(mockRecreate).not.toHaveBeenCalled();
  });

  it("is called off in the game, if the players were told of it", async () => {
    const at = new Date(Date.now() + 1000);
    const serverId = await seedServer("running", { at, announce: true, message: "Update" });
    await removeActor(serverId);

    await svc.runScheduledRestart(serverId, at);

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith(serverId, "say The planned restart was cancelled.");
  });

  it("stops counting down in the game, and is forgotten", async () => {
    const serverId = await seedServer("running", {
      at: new Date(Date.now() + 10_000 + 250),
      announce: true,
      message: "Update",
    });
    await removeActor(serverId);

    await svc.armScheduledRestarts();
    await wait(700);

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith(serverId, "say The planned restart was cancelled.");
    expect(await storedPlan(serverId)).toBeUndefined();
  });

  it("is still carried out for the owner of the project, who is on no access list", async () => {
    const at = new Date(Date.now() + 1000);
    const serverId = await seedServer("running", { at });
    await ServerModel.updateOne(
      { _id: serverId },
      { $set: { access: [], "scheduledRestart.createdBy": OWNER } },
    );

    await svc.runScheduledRestart(serverId, at);

    expect(mockRestart).toHaveBeenCalledWith(serverId, OWNER);
  });
});

describe("a plan and its clock", () => {
  it("restarts the server when the planned time is reached", async () => {
    const serverId = await seedServer("running", { at: new Date(Date.now() + 250) });

    await svc.armScheduledRestarts();
    expect(mockRestart).not.toHaveBeenCalled();
    await wait(700);

    expect(mockRestart).toHaveBeenCalledWith(serverId, ACTOR);
  });

  it("counts down in the game on the way there", async () => {
    // 10 s before the restart is the last moment players are told.
    const serverId = await seedServer("running", {
      at: new Date(Date.now() + 10_000 + 250),
      announce: true,
      message: "Update",
    });

    await svc.armScheduledRestarts();
    await wait(700);

    expect(mockSend).toHaveBeenCalledWith(serverId, "say Server restarts in 10 s: Update");
    expect(mockRestart).not.toHaveBeenCalled();
  });

  it("does not fire for a plan that was cancelled", async () => {
    const serverId = await seedServer("running", { at: new Date(Date.now() + 250) });
    await svc.armScheduledRestarts();

    await svc.cancelScheduledRestart(serverId);
    await wait(700);

    expect(mockRestart).not.toHaveBeenCalled();
  });
});

describe("after the panel itself was restarted", () => {
  it("still restarts a server whose time passed a moment ago", async () => {
    const serverId = await seedServer("running", { at: new Date(Date.now() - 30_000) });

    await svc.armScheduledRestarts();
    await wait(400);

    expect(mockRestart).toHaveBeenCalledWith(serverId, ACTOR);
  });

  it("drops a plan whose time passed long ago: nobody expects that restart any more", async () => {
    const serverId = await seedServer("running", { at: new Date(Date.now() - 60 * MINUTE) });

    await svc.armScheduledRestarts();
    await wait(300);

    expect(mockRestart).not.toHaveBeenCalled();
    expect(await storedPlan(serverId)).toBeUndefined();
  });

  it("says in the project's activity, in the planner's name, that the plan was dropped and why", async () => {
    const at = new Date(Date.now() - 60 * MINUTE);
    const serverId = await seedServer("running", { at });

    await svc.armScheduledRestarts();

    expect(await droppedInLog(serverId)).toEqual([
      {
        projectKey: "proj",
        actor: ACTOR,
        details: { serverId, serverName: "MC", at: at.toISOString(), reason: "panelStopped" },
      },
    ]);
  });
});

describe("a plan whose time comes while the panel is in maintenance", () => {
  // Nothing changes while the panel is in maintenance (a move of the panel is
  // under way), and a restart is a change on a server too.
  let maintenance: typeof import("@/lib/services/maintenance");
  /** The looks the plan asks to take again later, in the order asked. */
  let lookAgain: { delay: number; run: () => void }[];
  let timeoutSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    maintenance = await import("@/lib/services/maintenance");
  });

  beforeEach(() => {
    lookAgain = [];
    const realSetTimeout = globalThis.setTimeout;
    timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      delay?: number,
      ...rest: unknown[]
    ) => {
      if (delay === MINUTE) lookAgain.push({ delay, run });
      return realSetTimeout(run, delay, ...rest);
    }) as typeof setTimeout);
  });

  afterEach(async () => {
    timeoutSpy.mockRestore();
    await maintenance.setMaintenance(null);
    maintenance.forgetMaintenance();
  });

  /** Takes the look the plan asked for, as its clock would a minute later. */
  async function nextLook() {
    const look = lookAgain.shift();
    expect(look).toBeDefined();
    look!.run();
    await wait(150);
  }

  it("is kept, and looked at again a minute later", async () => {
    const at = new Date(Date.now() - 1000);
    const serverId = await seedServer("running", { at });
    await maintenance.setMaintenance({ reason: "move", by: null });

    await svc.runScheduledRestart(serverId, at);

    expect(mockRestart).not.toHaveBeenCalled();
    expect((await storedPlan(serverId))?.at).toEqual(at);
    expect(lookAgain).toHaveLength(1);
  });

  it("keeps waiting while maintenance goes on", async () => {
    const at = new Date(Date.now() - 1000);
    const serverId = await seedServer("running", { at });
    await maintenance.setMaintenance({ reason: "move", by: null });
    await svc.runScheduledRestart(serverId, at);

    await nextLook();

    expect(mockRestart).not.toHaveBeenCalled();
    expect((await storedPlan(serverId))?.at).toEqual(at);
    expect(lookAgain).toHaveLength(1);
  });

  it("is carried out when maintenance ends within 5 minutes of its time", async () => {
    const at = new Date(Date.now() - 1000);
    const serverId = await seedServer("running", { at });
    await maintenance.setMaintenance({ reason: "move", by: null });
    await svc.runScheduledRestart(serverId, at);

    await maintenance.setMaintenance(null);
    await nextLook();

    expect(mockRestart).toHaveBeenCalledWith(serverId, ACTOR);
    expect(await storedPlan(serverId)).toBeUndefined();
  });

  it("is dropped, with a line in the log, when maintenance ends later than that", async () => {
    // A restart out of the blue, long after the time the players were told.
    const at = new Date(Date.now() - 6 * MINUTE);
    const serverId = await seedServer("running", { at, announce: true });
    await maintenance.setMaintenance({ reason: "move", by: null });
    await svc.runScheduledRestart(serverId, at);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    await maintenance.setMaintenance(null);
    await nextLook();

    expect(mockRestart).not.toHaveBeenCalled();
    expect(mockRecreate).not.toHaveBeenCalled();
    expect(await storedPlan(serverId)).toBeUndefined();
    expect(info.mock.calls.map((call) => String(call[0])).join("\n")).toMatch(
      new RegExp(`Dropped the restart of ${serverId}.*maintenance`),
    );
    expect(mockSend).toHaveBeenCalledWith(serverId, "say The planned restart was cancelled.");
    expect(lookAgain).toHaveLength(0);
    info.mockRestore();
  });

  it("is said in the project's activity when it is dropped, in the planner's name, so an admin sees it", async () => {
    const at = new Date(Date.now() - 6 * MINUTE);
    const serverId = await seedServer("running", { at, announce: true });
    await maintenance.setMaintenance({ reason: "move", by: null });
    await svc.runScheduledRestart(serverId, at);
    expect(await droppedInLog(serverId)).toEqual([]);

    await maintenance.setMaintenance(null);
    await nextLook();

    expect(await droppedInLog(serverId)).toEqual([
      {
        projectKey: "proj",
        actor: ACTOR,
        details: { serverId, serverName: "MC", at: at.toISOString(), reason: "maintenance" },
      },
    ]);
  });

  it("is said in the activity once, not again by a later look", async () => {
    const at = new Date(Date.now() - 6 * MINUTE);
    const serverId = await seedServer("running", { at });
    await maintenance.setMaintenance({ reason: "move", by: null });
    await svc.runScheduledRestart(serverId, at);
    await maintenance.setMaintenance(null);
    await nextLook();
    await svc.runScheduledRestart(serverId, at);

    expect(await droppedInLog(serverId)).toHaveLength(1);
  });

  it("waits too while the panel cannot tell whether it is in maintenance", async () => {
    const at = new Date(Date.now() - 1000);
    const serverId = await seedServer("running", { at });
    globalThis.aetheraMaintenance = { loaded: false, value: null, unknown: true };

    await svc.runScheduledRestart(serverId, at);

    expect(mockRestart).not.toHaveBeenCalled();
    expect((await storedPlan(serverId))?.at).toEqual(at);
  });

  it("does not come back once it was cancelled while it waited", async () => {
    const at = new Date(Date.now() - 1000);
    const serverId = await seedServer("running", { at });
    await maintenance.setMaintenance({ reason: "move", by: null });
    await svc.runScheduledRestart(serverId, at);

    await svc.cancelScheduledRestart(serverId);
    await maintenance.setMaintenance(null);
    await nextLook();

    expect(mockRestart).not.toHaveBeenCalled();
  });
});
