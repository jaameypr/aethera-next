import { readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import {
  acceptGeneration,
  INTERNAL_PANEL_URL,
  isRunnerPanelUrl,
  openAnnouncement,
  printable,
  type Announcement,
} from "../protocol/messages";
import { loadState, OTHER_URLS_MAX, writeWhole, type RunnerState } from "./state";

/**
 * Which address of the panel a runner talks to (moving the panel, design
 * 6.9). The panel announces a new address over the connection (the order
 * `node.announce`); the runner keeps it as another address and does not
 * switch there and then. It switches only when the address it talks to
 * stops answering and another one shows the pinned key with a higher
 * generation (runner.ts). On the node, the owner can point it to an address
 * by hand (`aethera-runner point`): a file in its state folder, which the
 * runner tries first at its next connection attempt.
 */

/** The panel is not one this runner talks to (another key, a lower generation). */
export class PanelRefused extends Error {
  constructor(
    message: string,
    /** Refused for a generation lower than the highest the runner has seen. */
    readonly lowerGeneration = false,
  ) {
    super(message);
    this.name = "PanelRefused";
  }
}

/**
 * The announcement, if the pinned key signed it, its generation is not lower
 * than the highest seen (design 6.5, 6.9), and it is newer than the last one
 * taken: a higher generation, or the same one issued later (both the panel's
 * own values, so the runner's clock plays no part). Throws otherwise.
 */
export function newerAnnouncement(state: RunnerState, signed: unknown): Announcement {
  const announcement = openAnnouncement(signed, state.panelPublicKey);
  if (!acceptGeneration(state.highestGeneration, announcement.generation).ok) {
    throw new PanelRefused(
      `The announcement's generation ${announcement.generation} is lower than ${state.highestGeneration}`,
      true,
    );
  }
  const last = state.lastAnnouncement;
  if (
    last &&
    (announcement.generation < last.generation ||
      (announcement.generation === last.generation && announcement.issuedAt <= last.issuedAt))
  ) {
    throw new PanelRefused("The announcement is not newer than the last one this runner took");
  }
  return announcement;
}

/** `urls` as the other addresses beside `current`: newest first, each once, not `current`, OTHER_URLS_MAX at most. */
export function otherAddresses(current: string, urls: readonly string[]): string[] {
  return [...new Set(urls)].filter((url) => url !== current).slice(0, OTHER_URLS_MAX);
}

/**
 * The state after the panel announced an address: kept as the first other
 * address, or, when it is the address the runner talks to, only noted as the
 * last announcement. The highest generation stays as it is: the panel the
 * runner talks to is served until the runner switches. Throws for an
 * announcement newerAnnouncement refuses.
 */
export function keepAnnouncement(
  state: RunnerState,
  signed: unknown,
): { state: RunnerState; announcement: Announcement } {
  const announcement = newerAnnouncement(state, signed);
  const lastAnnouncement = { generation: announcement.generation, issuedAt: announcement.issuedAt };
  if (announcement.url === state.panelUrl) return { state: { ...state, lastAnnouncement }, announcement };
  return {
    state: {
      ...state,
      otherUrls: otherAddresses(state.panelUrl, [announcement.url, ...(state.otherUrls ?? [])]),
      lastAnnouncement,
    },
    announcement,
  };
}

/**
 * The state after the runner switched to `url`, where the panel showed
 * `generation`: the address before is the first other address now.
 */
export function switchedTo(state: RunnerState, url: string, generation: number): RunnerState {
  return {
    ...state,
    panelUrl: url,
    otherUrls: otherAddresses(url, [state.panelUrl, ...(state.otherUrls ?? [])]),
    highestGeneration: Math.max(state.highestGeneration, generation),
  };
}

// ---------------------------------------------------------------------------
// An address the owner pointed the runner to, by hand on the node
// ---------------------------------------------------------------------------

/** In the state folder: written by `aethera-runner point`, read and removed by the running runner. */
export const POINT_FILE = "point.json";
const POINT_MAX_BYTES = 4096;

/** An address as it is given, without slashes at its end. */
export function withoutTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Writes the address whole or not at all, readable by the runner only (see writeWhole). */
export async function writePoint(dir: string, url: string): Promise<void> {
  if (!isRunnerPanelUrl(url)) throw new Error("Not an address a runner talks to");
  await writeWhole(dir, POINT_FILE, `${JSON.stringify({ url })}\n`);
}

/**
 * What the file holds: null when there is none, the address, or why it
 * holds none (it is then to be removed).
 */
export async function readPoint(dir: string): Promise<{ url: string } | { invalid: string } | null> {
  const file = path.join(dir, POINT_FILE);
  let text: string;
  try {
    const info = await stat(file);
    if (!info.isFile()) return { invalid: "it is not a file" };
    if (info.size > POINT_MAX_BYTES) return { invalid: "it is too large" };
    text = await readFile(file, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    return { invalid: `it cannot be read: ${code ?? String(err)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { invalid: "it is not JSON" };
  }
  const url = (parsed as { url?: unknown } | null)?.url;
  if (typeof url !== "string") return { invalid: 'it names no "url"' };
  const address = withoutTrailingSlashes(url);
  if (!isRunnerPanelUrl(address)) {
    return {
      invalid: `"${printable(url.slice(0, 200))}" is not an address a runner talks to (https, or ${INTERNAL_PANEL_URL})`,
    };
  }
  return { url: address };
}

export async function removePoint(dir: string): Promise<void> {
  try {
    await unlink(path.join(dir, POINT_FILE));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/**
 * `aethera-runner point <url>`, for a runner of either role: run beside
 * `run`, it writes the address into the state folder `dir`, which the
 * running runner reads at its next connection attempt and removes once it
 * took it. What to print; throws for an address it does not take, or a
 * runner that is not enrolled.
 */
export async function pointRunner(dir: string, args: string[]): Promise<string> {
  if (args.length !== 1) throw new Error("point needs the panel's address, and nothing more: point <url>");
  const url = withoutTrailingSlashes(args[0]);
  if (!isRunnerPanelUrl(url)) {
    throw new Error(
      `Not an address the runner talks to: give the panel's https address (or ${INTERNAL_PANEL_URL} on the panel's own machine)`,
    );
  }
  const state = await loadState(dir);
  if (!state) throw new Error("This runner is not enrolled: there is no panel to point it to.");
  if (url === state.panelUrl) {
    await removePoint(dir);
    return `[aethera] The runner talks to ${url} already.`;
  }
  await writePoint(dir, url);
  return `[aethera] The runner tries ${url} at its next connection attempt: when the panel at ${state.panelUrl} stops answering, within a minute.`;
}
