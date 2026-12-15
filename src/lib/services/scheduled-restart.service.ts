import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IScheduledRestart, type IServer } from "@/lib/db/models/server";
import {
  beginRecreateServer,
  beginRestartServer,
  sendConsoleCommand,
} from "@/lib/services/server.service";
import { assertServerPermission } from "@/lib/services/server-access";
import { MaintenanceError, assertNotInMaintenance } from "@/lib/services/maintenance";
import { HttpError, badRequest, forbidden, notFound } from "@/lib/api/errors";
import { resolveLocale } from "@/lib/i18n/index";
import { logAction } from "@/lib/services/project.service";
import {
  MAX_AHEAD_MS,
  announcementText,
  cancellationText,
  cleanMessage,
  countdownMarks,
  restartPlanInfo,
  type RestartPlanInfo,
} from "@/lib/servers/restart-plan";

/**
 * A restart planned for later: once, at a set time, optionally announced to
 * the players with a countdown.
 *
 * The plan is kept on the server's record, the clock in this process. The
 * record is the truth: a timer that fires only carries out the plan it finds
 * there under its own time, so one that was replaced or cancelled in the
 * meantime does nothing, and the plans are picked up again when the panel
 * starts (armScheduledRestarts, from instrumentation).
 *
 * A plan acts in its planner's name, and may wait for days. What the planner
 * may do on the server is therefore asked again whenever the plan does
 * something: a plan of someone who may no longer restart the server is void,
 * and a message of their own is only said in the game while they may use the
 * server's console.
 *
 * Nothing changes while the panel is in maintenance, a restart neither. A
 * plan whose time comes then is kept and looked at again every minute; once
 * maintenance is over it is carried out if its time passed at most a few
 * minutes ago, and dropped otherwise.
 */

/**
 * After a panel restart, or after maintenance, a plan this far past its time
 * is still carried out.
 */
const OVERDUE_GRACE_MS = 5 * 60 * 1000;
/** While the panel is in maintenance, a plan whose time came is looked at again this often. */
const MAINTENANCE_RECHECK_MS = 60 * 1000;
/** A time given by the clock must lie at least this far ahead. */
const MIN_AHEAD_MS = 5_000;

type Timer = ReturnType<typeof setTimeout>;
type Plan = Pick<IScheduledRestart, "at" | "announce" | "message" | "locale">;

// On globalThis, so that a reload of this module in development does not
// lose track of the timers the previous copy started.
const globals = globalThis as typeof globalThis & {
  __aetheraRestartTimers?: Map<string, Timer[]>;
};
const timersByServer = (globals.__aetheraRestartTimers ??= new Map<string, Timer[]>());

function disarm(serverId: string): void {
  for (const timer of timersByServer.get(serverId) ?? []) clearTimeout(timer);
  timersByServer.delete(serverId);
}

/** Says something in the game. A server that is not up has nobody to tell. */
async function say(serverId: string, text: string): Promise<void> {
  try {
    await sendConsoleCommand(serverId, `say ${text}`);
  } catch {
    // not running, or its console is not reachable
  }
}

/** What is needed of a server's record to ask what somebody may do on it. */
const ACCESS_FIELDS = "projectKey access";

/** Whether the user holds the permission on the server at this moment. */
async function holds(server: IServer, userId: string, permission: string): Promise<boolean> {
  try {
    await assertServerPermission(server, userId, permission);
    return true;
  } catch (err) {
    // Refused, or the project is gone. Anything else is no answer.
    if (err instanceof HttpError) return false;
    throw err;
  }
}

/** The end of a plan whose planner may no longer restart the server. */
async function voidPlan(serverId: string, plan: Pick<IScheduledRestart, "announce" | "locale">) {
  console.info(
    `[scheduled-restart] The restart of ${serverId} was planned by someone who may no longer restart it: dropped`,
  );
  if (plan.announce) await say(serverId, cancellationText(plan.locale ?? "en"));
}

/**
 * Tells the players how long is left until the restart planned for `at`.
 * Called by the plan's timers. Never throws.
 */
async function announceCountdown(serverId: string, at: Date, secondsLeft: number): Promise<void> {
  try {
    await connectDB();
    const server = await ServerModel.findOne({ _id: serverId, "scheduledRestart.at": at })
      .select(`${ACCESS_FIELDS} scheduledRestart`)
      .lean<IServer>();
    const plan = server?.scheduledRestart;
    if (!server || !plan?.announce) return;

    const planner = String(plan.createdBy);
    if (!(await holds(server, planner, "server.start"))) {
      disarm(serverId);
      await ServerModel.updateOne(
        { _id: serverId, "scheduledRestart.at": at },
        { $unset: { scheduledRestart: 1 } },
      );
      await voidPlan(serverId, plan);
      return;
    }

    const ownWords = plan.message && (await holds(server, planner, "server.console"));
    await say(
      serverId,
      announcementText(plan.locale, secondsLeft, ownWords ? plan.message : undefined),
    );
  } catch (err) {
    console.warn(`[scheduled-restart] The countdown of ${serverId} could not be announced:`, err);
  }
}

function arm(serverId: string, plan: Plan, now: number): void {
  disarm(serverId);

  const at = new Date(plan.at).getTime();
  const timers: Timer[] = [];
  const later = (when: number, work: () => Promise<void>) => {
    const timer = setTimeout(() => void work(), Math.max(0, when - now));
    // A planned restart is no reason to keep the process alive.
    timer.unref?.();
    timers.push(timer);
  };

  if (plan.announce) {
    for (const mark of countdownMarks(at, now)) {
      later(mark.at, () => announceCountdown(serverId, new Date(at), mark.secondsLeft));
    }
  }
  later(at, () => runScheduledRestart(serverId, new Date(at)));

  timersByServer.set(serverId, timers);
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export interface ScheduleRestartInput {
  /** The time of the restart (ISO text or milliseconds) ... */
  at?: unknown;
  /** ... or how many minutes from now */
  inMinutes?: unknown;
  hard?: unknown;
  announce?: unknown;
  message?: unknown;
  /** The planner's language, for what the players are told */
  locale?: unknown;
}

function plannedTime(input: ScheduleRestartInput, now: number): number {
  let at: number;

  if (input.inMinutes !== undefined && input.inMinutes !== null) {
    const minutes = Number(input.inMinutes);
    if (!Number.isFinite(minutes) || minutes < 1) {
      throw badRequest("A restart can be planned one minute ahead at the earliest");
    }
    at = now + Math.round(minutes * 60_000);
  } else if (typeof input.at === "string" || typeof input.at === "number") {
    at = new Date(input.at).getTime();
    if (!Number.isFinite(at)) throw badRequest("The time of the restart is not a valid time");
    if (at < now + MIN_AHEAD_MS) throw badRequest("The time of the restart must lie in the future");
  } else {
    throw badRequest("The time of the restart is missing");
  }

  if (at > now + MAX_AHEAD_MS) throw badRequest("A restart can be planned at most 7 days ahead");
  return at;
}

/**
 * Plans a restart of a running server, in place of the one it may already
 * have planned. With `announce`, the players are told at once.
 *
 * Whether the actor may restart the server is for the caller to have asked.
 * A message of their own is more than that, and asked here.
 */
export async function scheduleRestart(
  serverId: string,
  actorId: string,
  input: ScheduleRestartInput,
): Promise<RestartPlanInfo> {
  const now = Date.now();
  const at = plannedTime(input ?? {}, now);
  const message = cleanMessage(input.message);

  const plan = {
    at: new Date(at),
    hard: input.hard === true,
    announce: input.announce === true,
    ...(message ? { message } : {}),
    locale: resolveLocale(typeof input.locale === "string" ? input.locale : undefined),
    createdBy: actorId,
  };

  await connectDB();

  if (message) {
    // Text of one's own in the game's chat is what the console is for.
    const record = await ServerModel.findById(serverId).select(ACCESS_FIELDS).lean<IServer>();
    if (!record) throw notFound("Server not found");
    if (!(await holds(record, actorId, "server.console"))) {
      throw forbidden("A message of your own needs the permission to use the server's console");
    }
  }

  const server = await ServerModel.findOneAndUpdate(
    { _id: serverId, status: "running" },
    { $set: { scheduledRestart: plan } },
    { returnDocument: "after" },
  )
    .select("_id")
    .lean();
  if (!server) {
    if (!(await ServerModel.exists({ _id: serverId }))) throw notFound("Server not found");
    throw badRequest("Server is not running: there is nothing to restart");
  }

  arm(serverId, plan, now);
  if (plan.announce) {
    await say(serverId, announcementText(plan.locale, (at - now) / 1000, plan.message));
  }

  return restartPlanInfo(plan)!;
}

/** Takes the planned restart back. Players who were told of it are told so. */
export async function cancelScheduledRestart(serverId: string): Promise<void> {
  await connectDB();
  disarm(serverId);

  const before = await ServerModel.findOneAndUpdate(
    { _id: serverId, scheduledRestart: { $exists: true } },
    { $unset: { scheduledRestart: 1 } },
    { returnDocument: "before" },
  )
    .select("scheduledRestart")
    .lean();

  const plan = before?.scheduledRestart;
  if (plan?.announce) await say(serverId, cancellationText(plan.locale ?? "en"));
}

// ---------------------------------------------------------------------------
// Carrying it out
// ---------------------------------------------------------------------------

/** Whether the panel refuses changes now: in maintenance, or not knowing whether it is. */
function inMaintenance(): boolean {
  try {
    assertNotInMaintenance();
    return false;
  } catch (err) {
    if (err instanceof MaintenanceError) return true;
    throw err;
  }
}

/** Looks at the plan for `at` again in a minute, as maintenance holds it back. */
function lookAgainLater(serverId: string, at: Date): void {
  const timer = setTimeout(() => void carryOut(serverId, at, true), MAINTENANCE_RECHECK_MS);
  timer.unref?.();
  // With the plan's own timers: cancelling or replacing the plan stops it.
  timersByServer.set(serverId, [...(timersByServer.get(serverId) ?? []), timer]);
}

/**
 * Restarts the server if it still has a restart planned for exactly `at`,
 * or, during maintenance, waits for its end. Called by the plan's timer.
 * Never throws.
 */
export async function runScheduledRestart(serverId: string, at: Date): Promise<void> {
  await carryOut(serverId, at, false);
}

/** `waited`: the plan's time came during maintenance, and this is a later look. */
async function carryOut(serverId: string, at: Date, waited: boolean): Promise<void> {
  try {
    if (inMaintenance()) {
      // The plan stays on record; whether it is still wanted is decided once
      // maintenance is over. A plan cancelled or replaced meanwhile is not
      // looked at again (when the database cannot be asked, it is).
      const planned = await connectDB()
        .then(() => ServerModel.exists({ _id: serverId, "scheduledRestart.at": at }))
        .then(Boolean, () => true);
      if (!planned) return;
      if (!waited) {
        console.info(
          `[scheduled-restart] The panel is in maintenance: the restart of ${serverId} planned for ${at.toISOString()} waits until it ends`,
        );
      }
      lookAgainLater(serverId, at);
      return;
    }

    await connectDB();

    if (waited && Date.now() > at.getTime() + OVERDUE_GRACE_MS) {
      // Maintenance lasted past the plan's time. A restart out of the blue,
      // long after the time the players were told, is not what was planned.
      const before = await ServerModel.findOneAndUpdate(
        { _id: serverId, "scheduledRestart.at": at },
        { $unset: { scheduledRestart: 1 } },
        { returnDocument: "before" },
      )
        .select("scheduledRestart projectKey name")
        .lean<IServer>();
      const plan = before?.scheduledRestart;
      if (!before || !plan) return;
      disarm(serverId);
      console.info(
        `[scheduled-restart] Dropped the restart of ${serverId} planned for ${at.toISOString()}: its time passed while the panel was in maintenance`,
      );
      await logDropped(before, plan, "maintenance");
      if (plan.announce) await say(serverId, cancellationText(plan.locale ?? "en"));
      return;
    }

    // Taking the plan off the record is what entitles to carry it out: it
    // can be done once, and not for a plan that was replaced or cancelled.
    const server = await ServerModel.findOneAndUpdate(
      { _id: serverId, "scheduledRestart.at": at },
      { $unset: { scheduledRestart: 1 } },
      { returnDocument: "before" },
    )
      .select(`${ACCESS_FIELDS} status scheduledRestart`)
      .lean<IServer>();
    const plan = server?.scheduledRestart;
    if (!server || !plan) return;

    disarm(serverId);

    if (server.status !== "running") {
      console.info(
        `[scheduled-restart] Server ${serverId} is ${server.status} at its planned restart: nothing to restart`,
      );
      return;
    }

    const actorId = String(plan.createdBy);
    if (!(await holds(server, actorId, "server.start"))) {
      await voidPlan(serverId, plan);
      return;
    }

    if (plan.hard) {
      // Nobody is there to be asked whether to move to a newer Minecraft
      // version: the server is rebuilt on the one it has.
      await beginRecreateServer(serverId, actorId, { versionAction: "keep" });
    } else {
      await beginRestartServer(serverId, actorId);
    }
  } catch (err) {
    console.warn(`[scheduled-restart] The planned restart of ${serverId} was not carried out:`, err);
  }
}

/**
 * A plan dropped because its time passed while the panel could not carry it
 * out: said in the project's activity, in its planner's name, so whoever
 * looks at the panel sees it, not only its log. Never throws.
 */
async function logDropped(
  server: Pick<IServer, "_id" | "projectKey" | "name">,
  plan: IScheduledRestart,
  reason: "maintenance" | "panelStopped",
): Promise<void> {
  try {
    await logAction(server.projectKey, "SERVER_RESTART_DROPPED", String(plan.createdBy), {
      serverId: String(server._id),
      serverName: server.name,
      at: new Date(plan.at).toISOString(),
      reason,
    });
  } catch (err) {
    console.warn(`[scheduled-restart] The dropped restart of ${String(server._id)} could not be put in the activity:`, err);
  }
}

/**
 * Sets the clocks for the plans on record. Called once when the panel starts:
 * its timers did not survive the restart, the plans did.
 */
export async function armScheduledRestarts(now: number = Date.now()): Promise<void> {
  await connectDB();

  const servers = await ServerModel.find({ scheduledRestart: { $exists: true } })
    .select("scheduledRestart projectKey name")
    .lean<IServer[]>();

  for (const server of servers) {
    const plan = server.scheduledRestart;
    if (!plan) continue;

    const serverId = String(server._id);
    const at = new Date(plan.at).getTime();

    if (at < now - OVERDUE_GRACE_MS) {
      // Its time passed while the panel was down. A restart out of the blue,
      // hours late, is not what was planned.
      const dropped = await ServerModel.updateOne(
        { _id: server._id, "scheduledRestart.at": plan.at },
        { $unset: { scheduledRestart: 1 } },
      );
      if (dropped.modifiedCount !== 1) continue;
      console.info(
        `[scheduled-restart] Dropped the restart of ${serverId} planned for ${new Date(at).toISOString()}: its time passed while the panel was not running`,
      );
      await logDropped(server, plan, "panelStopped");
      continue;
    }

    arm(serverId, plan, now);
  }
}

/** Stops every clock. The plans stay on record. */
export function stopScheduledRestarts(): void {
  for (const serverId of [...timersByServer.keys()]) disarm(serverId);
}
