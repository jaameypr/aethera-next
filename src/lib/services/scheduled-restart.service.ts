import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IScheduledRestart } from "@/lib/db/models/server";
import {
  beginRecreateServer,
  beginRestartServer,
  sendConsoleCommand,
} from "@/lib/services/server.service";
import { badRequest, notFound } from "@/lib/api/errors";
import { resolveLocale } from "@/lib/i18n/index";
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
 */

/** After a panel restart, a plan this far past its time is still carried out. */
const OVERDUE_GRACE_MS = 5 * 60 * 1000;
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
      later(mark.at, () =>
        say(serverId, announcementText(plan.locale, mark.secondsLeft, plan.message)),
      );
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

/**
 * Restarts the server if it still has a restart planned for exactly `at`.
 * Called by the plan's timer. Never throws.
 */
export async function runScheduledRestart(serverId: string, at: Date): Promise<void> {
  try {
    await connectDB();

    // Taking the plan off the record is what entitles to carry it out: it
    // can be done once, and not for a plan that was replaced or cancelled.
    const server = await ServerModel.findOneAndUpdate(
      { _id: serverId, "scheduledRestart.at": at },
      { $unset: { scheduledRestart: 1 } },
      { returnDocument: "before" },
    )
      .select("status scheduledRestart")
      .lean();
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
 * Sets the clocks for the plans on record. Called once when the panel starts:
 * its timers did not survive the restart, the plans did.
 */
export async function armScheduledRestarts(now: number = Date.now()): Promise<void> {
  await connectDB();

  const servers = await ServerModel.find({ scheduledRestart: { $exists: true } })
    .select("scheduledRestart")
    .lean();

  for (const server of servers) {
    const plan = server.scheduledRestart;
    if (!plan) continue;

    const serverId = String(server._id);
    const at = new Date(plan.at).getTime();

    if (at < now - OVERDUE_GRACE_MS) {
      // Its time passed while the panel was down. A restart out of the blue,
      // hours late, is not what was planned.
      await ServerModel.updateOne(
        { _id: server._id, "scheduledRestart.at": plan.at },
        { $unset: { scheduledRestart: 1 } },
      );
      console.info(
        `[scheduled-restart] Dropped the restart of ${serverId} planned for ${new Date(at).toISOString()}: its time passed while the panel was not running`,
      );
      continue;
    }

    arm(serverId, plan, now);
  }
}

/** Stops every clock. The plans stay on record. */
export function stopScheduledRestarts(): void {
  for (const serverId of [...timersByServer.keys()]) disarm(serverId);
}
