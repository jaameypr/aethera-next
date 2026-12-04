/**
 * A restart planned for later: what of it the page is shown, and what the
 * players are told in the game. The planning itself, and the clock that
 * carries it out, are in scheduled-restart.service.
 *
 * Nothing here touches the database or a timer, so it can be used anywhere.
 */

import { buildT, getTranslations } from "@/lib/i18n/index";
import type { Locale } from "@/lib/i18n/types";

/** How long before the restart the players are told again, in seconds. */
export const COUNTDOWN_SECONDS = [600, 300, 60, 10] as const;

/** A planned restart can lie at most this far ahead. */
export const MAX_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_MESSAGE_LENGTH = 200;

/** What the server's page knows of the plan. */
export interface RestartPlanInfo {
  /** ISO time of the restart */
  at: string;
  hard: boolean;
  announce: boolean;
  message?: string;
}

interface StoredPlan {
  at: Date | string;
  hard?: boolean;
  announce?: boolean;
  message?: string;
}

export function restartPlanInfo(plan: StoredPlan | null | undefined): RestartPlanInfo | undefined {
  if (!plan?.at) return undefined;
  return {
    at: new Date(plan.at).toISOString(),
    hard: !!plan.hard,
    announce: !!plan.announce,
    ...(plan.message ? { message: plan.message } : {}),
  };
}

/** The moments still ahead at which the players are told, earliest first. */
export function countdownMarks(at: number, now: number): { at: number; secondsLeft: number }[] {
  return COUNTDOWN_SECONDS.map((secondsLeft) => ({ at: at - secondsLeft * 1000, secondsLeft })).filter(
    (mark) => mark.at > now,
  );
}

/** "10 min", "10 s", "3 h": short enough for every language the panel speaks. */
export function formatTimeLeft(seconds: number): string {
  if (seconds >= 2 * 3600) return `${Math.round(seconds / 3600)} h`;
  if (seconds >= 60) return `${Math.round(seconds / 60)} min`;
  return `${Math.max(1, Math.round(seconds))} s`;
}

/**
 * When the restart is, for whoever reads the page: the time of day, and the
 * day too when that is not today. In the reader's own time zone.
 */
export function formatPlanTime(at: Date, locale: string, now: Date = new Date()): string {
  const today =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  // The time the way the language writes a time ("03:05", "3:05 AM"); asked
  // for together with the day, German would lose the leading zero.
  const time = at.toLocaleTimeString(locale, { timeStyle: "short" });
  if (today) return time;
  const day = at.toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
  return `${day}, ${time}`;
}

/**
 * The planner's message as one plain line. It becomes part of a console
 * command ("say ..."): a line break in it would end that command and start
 * another one, typed by whoever wrote the message.
 */
export function cleanMessage(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const line = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, MAX_MESSAGE_LENGTH);
  return line || undefined;
}

const translators = new Map<Locale, ReturnType<typeof buildT>>();

function translator(locale: Locale) {
  let t = translators.get(locale);
  if (!t) {
    t = buildT(getTranslations(locale));
    translators.set(locale, t);
  }
  return t;
}

/** What the players read in the chat when `secondsLeft` remain. */
export function announcementText(locale: Locale, secondsLeft: number, message?: string): string {
  const t = translator(locale);
  const time = formatTimeLeft(secondsLeft);
  return message
    ? t("servers.schedule.announceWith", { time, message })
    : t("servers.schedule.announce", { time });
}

export function cancellationText(locale: Locale): string {
  return translator(locale)("servers.schedule.announceCancelled");
}
