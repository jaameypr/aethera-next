import { RunningJobs, trackJobs } from "./jobs";
import { randomBytes } from "node:crypto";
import { b64url } from "../protocol/codec";
import { signBytes, verifyBytes } from "../protocol/keys";
import {
  acceptGeneration,
  FIRST_LINE_TIMEOUT_MS,
  HEARTBEAT_EVERY_MS,
  LONG_POLL_HOLD_MS,
  openAnnouncement,
  ORDER_HEADER,
  READ_TIMEOUT_MS,
  RUNNER_ROUTES,
  SESSION_RENEW_MS,
  STREAM_ALIVE_EVERY_MS,
  statement,
  type Answer,
} from "../protocol/messages";
import type { Host } from "../types";
import { Autonomy } from "./autonomy";
import { PanelClient, PanelError } from "./client";
import { EventReporter } from "./events";
import { OrderHandler } from "./orders";
import { RunnerStreams } from "./streams";
import { RunnerTransfers, type TransferTiming } from "./transfer";
import { loadKey, loadState, StateStore, type RunnerState } from "./state";
import { readEvents, StreamHeldBack } from "./stream";
import { RUNNER_VERSION } from "./version";

/**
 * The runner's life: open a session with its key, keep a connection to the
 * panel (every request started here: the event stream of orders, or long
 * polling where the stream is held back), say it is there, answer orders,
 * renew the session, and start over with a growing pause whenever the
 * connection is lost. A panel that refuses the node is asked again, rarely.
 */

export interface Timing {
  heartbeatMs: number;
  renewMs: number;
  firstLineMs: number;
  readTimeoutMs: number;
  backoffMinMs: number;
  backoffMaxMs: number;
  refusedWaitMs: number;
  pollTimeoutMs: number;
  /** An order stream that ends sooner than this, or a long poll that answers nothing sooner, counts as a failure. */
  steadyMs: number;
  /** How often events and stream data are handed to the panel. */
  pushEveryMs: number;
  /** How often the runner says which streams are open, if nothing else was pushed. */
  aliveEveryMs: number;
  /** How often what it did alone is reported again, while the panel has not taken it. */
  reportEveryMs: number;
  /** The wait before an answer the panel had no room for (429) is sent again. */
  answerBusyMs: number;
}

const DEFAULT_TIMING: Timing = {
  heartbeatMs: HEARTBEAT_EVERY_MS,
  renewMs: SESSION_RENEW_MS,
  firstLineMs: FIRST_LINE_TIMEOUT_MS,
  readTimeoutMs: READ_TIMEOUT_MS,
  backoffMinMs: 1_000,
  backoffMaxMs: 60_000,
  refusedWaitMs: 5 * 60_000,
  pollTimeoutMs: LONG_POLL_HOLD_MS + 15_000,
  steadyMs: 5_000,
  pushEveryMs: 250,
  aliveEveryMs: STREAM_ALIVE_EVERY_MS,
  reportEveryMs: 60_000,
  answerBusyMs: 1_000,
};

/** How often an answer is sent again while the panel has no room for it: about half a minute. */
const ANSWER_BUSY_TRIES = 30;

/** The id of an order in an envelope, for the long poll's "after". Not trusted for anything else. */
function orderIdOf(envelope: unknown): number | null {
  try {
    const text = Buffer.from(String((envelope as { order?: unknown }).order), "base64url").toString("utf-8");
    const id = (JSON.parse(text) as { id?: unknown }).id;
    return Number.isSafeInteger(id) ? (id as number) : null;
  } catch {
    return null;
  }
}

/** The panel is not one this runner talks to (another key, a lower generation). */
export class PanelRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PanelRefused";
  }
}

/**
 * A new panel address, if the pinned key signed it, its generation is not
 * lower than the highest seen (design 6.5, 6.9), and it is newer than the
 * last one taken: a higher generation, or the same one issued later (both
 * the panel's own values, so the runner's clock plays no part). The state it
 * returns is to be saved. Sending it is stage 7's.
 */
export function followAddress(state: RunnerState, signed: unknown): RunnerState {
  const announcement = openAnnouncement(signed, state.panelPublicKey);
  const generation = acceptGeneration(state.highestGeneration, announcement.generation);
  if (!generation.ok) {
    throw new PanelRefused(
      `The announcement's generation ${announcement.generation} is lower than ${state.highestGeneration}`,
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
  return {
    ...state,
    panelUrl: announcement.url,
    highestGeneration: generation.highest,
    lastAnnouncement: { generation: announcement.generation, issuedAt: announcement.issuedAt },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A pause that doubles up to `max` with every failure, a quarter either way, until it is reset. */
export class Backoff {
  private delay: number;

  constructor(
    private readonly min: number,
    private readonly max: number,
  ) {
    this.delay = min;
  }

  next(): number {
    const pause = Math.round(this.delay * (0.75 + Math.random() * 0.5));
    this.delay = Math.min(this.delay * 2, this.max);
    return pause;
  }

  reset(): void {
    this.delay = this.min;
  }
}

/**
 * The runner's own clock for its sessions: monotonic, never compared with a
 * time the panel names, since the two machines' clocks may differ.
 */
const monotonic = () => performance.now();

interface OpenSession {
  /** The nonce it was opened with: the orders handed to it carry this. */
  id: string;
  token: string;
  /** When it runs out, on the runner's monotonic clock. */
  deadline: number;
}

/** The sessions a runner holds at once: the one it uses, and the ones still open behind it. */
const HELD_SESSIONS = 4;

export async function runRunner(options: {
  stateDir: string;
  host: Host;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timing?: Partial<Timing>;
  /** How pieces of a transfer are tried again (transfer.ts); a test passes shorter pauses. */
  transferTiming?: Partial<TransferTiming>;
  log?: (line: string) => void;
  /** The kernel's boot id (see autonomy.ts); a test passes its own. */
  bootId?: () => Promise<string | null>;
}): Promise<void> {
  const t = { ...DEFAULT_TIMING, ...options.timing };
  const signal = options.signal ?? new AbortController().signal;
  const log = options.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));

  const loaded = await loadState(options.stateDir);
  const privateKeyPem = await loadKey(options.stateDir);
  if (!loaded || !privateKeyPem) {
    throw new Error("This runner is not enrolled. Run the install command the panel shows.");
  }
  const store = new StateStore(options.stateDir, loaded);
  const client = new PanelClient(store.state.panelUrl, options.fetch);
  // Every use of the host counts its backup jobs and holds back the
  // container of a server a backup is being restored into (jobs.ts).
  const jobs = new RunningJobs();
  const host = trackJobs(options.host, jobs);

  // What the runner does alone, its events and the streams the panel follows.
  const autonomy = new Autonomy({ dir: options.stateDir, host, bootId: options.bootId, log });
  await autonomy.load();
  const streams = new RunnerStreams();
  const reporter = new EventReporter({ host, autonomy, log });
  void reporter.start();
  signal.addEventListener("abort", () => {
    reporter.stop();
    streams.stopAll();
  });
  // After a boot of the node, the servers on the list are started, whether
  // the panel can be reached or not; the panel hears of it at the next connection.
  void autonomy.bootStart().catch((err) => log(`Going through the list after the boot failed: ${message(err)}`));
  // The sessions of the connection now: an order handed to one of them is taken.
  let held: string[] = [];
  const handler = new OrderHandler({
    nodeId: store.state.nodeId,
    panelPublicKey: store.state.panelPublicKey,
    store,
    ownSession: (id) => held.includes(id),
    host,
    streams,
    autonomy,
    jobs,
    transfers: new RunnerTransfers(client, { ...options.transferTiming, signal }),
    log,
  });
  let mode: "stream" | "poll" = "stream";

  /**
   * A session for this node, from a challenge the pinned key signed for this
   * request's own nonce. With `renew`, asked for with the session the runner
   * holds, which the panel counts as this node's.
   */
  async function openSession(renew = false): Promise<OpenSession> {
    const asked = monotonic();
    const nonce = b64url(randomBytes(32));
    const c = (await client.json(
      RUNNER_ROUTES.challenge,
      { nodeId: store.state.nodeId, nonce },
      { auth: renew, signal },
    )) as {
      challenge?: unknown;
      generation?: unknown;
      signature?: unknown;
    };
    if (typeof c.challenge !== "string" || typeof c.signature !== "string" || !Number.isSafeInteger(c.generation)) {
      throw new Error("The panel's challenge is not well-formed");
    }
    const generation = c.generation as number;
    const given = statement("challenge", store.state.nodeId, nonce, c.challenge, generation);
    if (!verifyBytes(store.state.panelPublicKey, given, c.signature)) {
      throw new PanelRefused(
        "The panel's challenge is not signed for this runner's request with the key pinned at enrollment",
      );
    }
    const accepted = acceptGeneration(store.state.highestGeneration, generation);
    if (!accepted.ok) {
      throw new PanelRefused(
        `The panel's generation ${generation} is lower than ${store.state.highestGeneration}, the highest this runner has seen ` +
          "(a panel restored from an older copy?). It is not served.",
      );
    }
    if (accepted.highest !== store.state.highestGeneration) {
      await store.update((s) => ({ ...s, highestGeneration: Math.max(s.highestGeneration, accepted.highest) }));
    }
    const s = (await client.json(
      RUNNER_ROUTES.session,
      {
        nodeId: store.state.nodeId,
        nonce,
        challenge: c.challenge,
        signature: signBytes(privateKeyPem!, statement("session", store.state.nodeId, nonce, c.challenge, generation)),
        runnerVersion: RUNNER_VERSION,
      },
      { auth: renew, signal },
    )) as { token?: unknown; expiresInMs?: unknown };
    const lasts = s.expiresInMs;
    if (typeof s.token !== "string" || !Number.isSafeInteger(lasts) || (lasts as number) < 1 || (lasts as number) > 3600_000) {
      throw new Error("The panel's session is not well-formed");
    }
    // Counted from when the runner asked, so it never outlasts the panel's.
    return { id: nonce, token: s.token, deadline: asked + (lasts as number) };
  }

  async function send(answer: Answer, conn: AbortSignal, lost: (err: unknown) => void): Promise<void> {
    // The order named in a header: the panel reads no byte of a large answer
    // before it knows the order. It reads two large answers of a node at a
    // time and asks for a third again (429): that is waited out, for as long
    // as an order's answer is of use.
    const headers = { [ORDER_HEADER]: String(answer.orderId) };
    for (let attempt = 0, busy = 0; attempt < 3 && busy < ANSWER_BUSY_TRIES && !conn.aborted; ) {
      try {
        await client.request(RUNNER_ROUTES.answer, answer, { signal: conn, timeoutMs: 60_000, headers });
        return;
      } catch (err) {
        if (err instanceof PanelError && err.status === 404) return; // answered already, or given up on
        if (err instanceof PanelError && err.status === 401) return lost(err);
        if (err instanceof PanelError && err.status === 429) {
          busy++;
          await sleep(t.answerBusyMs, conn);
          continue;
        }
        attempt++;
        await sleep(500 * attempt, conn);
      }
    }
  }

  /**
   * One connection: lasts until the session is lost or the panel cannot be
   * reached. `healthy` is called when the way to the panel works (a line of
   * the order stream, a heartbeat or a long poll that came back).
   */
  async function connection(first: OpenSession, healthy: () => void): Promise<void> {
    const conn = new AbortController();
    const stop = () => conn.abort();
    signal.addEventListener("abort", stop);
    let current = first;
    held = [first.id];
    let failure: unknown = null;
    const lost = (err: unknown) => {
      if (conn.signal.aborted) return;
      failure = err;
      conn.abort();
    };
    client.setSession({ nodeId: store.state.nodeId, token: current.token });

    const heartbeat = setInterval(() => {
      client
        .request(RUNNER_ROUTES.heartbeat, {}, { signal: conn.signal, timeoutMs: 15_000 })
        .then(() => healthy())
        .catch((err) => lost(err));
    }, t.heartbeatMs);

    // A stream that ends at once, or a long poll that answers nothing at
    // once (a proxy that cuts it), is opened again only after a pause that
    // grows; one that stayed is opened again at once.
    const reopening = new Backoff(t.backoffMinMs, t.backoffMaxMs);
    const steady = async (since: number, what: string) => {
      if (monotonic() - since >= t.steadyMs) return reopening.reset();
      const pause = reopening.next();
      log(`The ${what} ended at once. Opening it again in ${(pause / 1000).toFixed(1)} s.`);
      await sleep(pause, conn.signal);
    };

    // The session ends when it runs out, unless a renewal came in time.
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const runsOutAt = (s: OpenSession) => {
      clearTimeout(expiry);
      expiry = setTimeout(() => lost(new Error("The session ran out")), Math.max(0, s.deadline - monotonic()));
    };
    runsOutAt(current);

    // A renewal that fails keeps the session it has and tries again, sooner,
    // until the session runs out. One that comes back after this connection
    // ended is let go.
    const renewing = new Backoff(t.backoffMinMs, t.backoffMaxMs);
    let renewTimer: ReturnType<typeof setTimeout> | undefined;
    const renewIn = (ms: number) => {
      renewTimer = setTimeout(() => void renew(), ms);
    };
    const renew = async () => {
      if (conn.signal.aborted) return;
      try {
        const next = await openSession(true);
        if (conn.signal.aborted) return;
        current = next;
        held = [...held, next.id].slice(-HELD_SESSIONS);
        client.setSession({ nodeId: store.state.nodeId, token: next.token });
        runsOutAt(next);
        renewing.reset();
        renewIn(t.renewMs);
      } catch (err) {
        if (conn.signal.aborted) return;
        if (err instanceof PanelRefused || (err instanceof PanelError && err.status === 403)) return lost(err);
        const pause = renewing.next();
        log(`Could not renew the session: ${message(err)}. It holds; trying again in ${(pause / 1000).toFixed(1)} s.`);
        renewIn(pause);
      }
    };
    renewIn(t.renewMs);

    // Events, stream data and what it did alone go to the panel while the
    // connection is up. A push that fails loses what it carried (see
    // events.ts); a report is sent again until the panel took it.
    reporter.setConnected(true);
    let lastPush = 0;
    let lastReport = -Infinity;
    let pushing = false;
    const push = async () => {
      if (pushing || conn.signal.aborted) return;
      pushing = true;
      try {
        await reporter.flush(async (body) => {
          await client.request(RUNNER_ROUTES.events, body, { signal: conn.signal, timeoutMs: 15_000 });
        });
        if (streams.hasData() || (streams.ids().length && monotonic() - lastPush >= t.aliveEveryMs)) {
          const data = streams.take();
          lastPush = monotonic();
          const answer = (await client.json(RUNNER_ROUTES.stream, data, {
            signal: conn.signal,
            timeoutMs: 15_000,
          })) as { unknown?: unknown };
          if (Array.isArray(answer.unknown)) {
            for (const id of answer.unknown.slice(0, 1024)) if (typeof id === "string") streams.stop(id);
          }
        }
        const items = autonomy.pending();
        if (items.length && monotonic() - lastReport >= t.reportEveryMs) {
          lastReport = monotonic();
          const answer = (await client.json(RUNNER_ROUTES.report, { items }, {
            signal: conn.signal,
            timeoutMs: 15_000,
          })) as { taken?: unknown };
          if (Array.isArray(answer.taken)) {
            await autonomy.taken(answer.taken.filter((id): id is string => typeof id === "string"));
            log(`Reported to the panel what this runner did alone (${items.length}).`);
          }
        }
      } catch (err) {
        if (!conn.signal.aborted) {
          if (err instanceof PanelError && err.status === 401) lost(err);
          else log(`Could not hand data to the panel: ${message(err)}`);
        }
      } finally {
        pushing = false;
      }
    };
    const pump = setInterval(() => void push(), t.pushEveryMs);

    const take = async (envelope: unknown) => {
      const answer = await handler.handle(envelope);
      if (answer) await send(answer, conn.signal, lost);
      return answer;
    };

    try {
      let after = 0;
      while (!conn.signal.aborted) {
        if (monotonic() >= current.deadline) throw new Error("The session ran out");
        const since = monotonic();
        if (mode === "stream") {
          const headers = new AbortController();
          const headerTimer = setTimeout(() => headers.abort(), t.readTimeoutMs);
          let res: Response;
          try {
            res = await client.request(RUNNER_ROUTES.channel, {}, {
              signal: AbortSignal.any([conn.signal, headers.signal]),
              timeoutMs: 24 * 3600_000,
            });
          } finally {
            clearTimeout(headerTimer);
          }
          try {
            await readEvents(res, {
              firstLineMs: t.firstLineMs,
              readTimeoutMs: t.readTimeoutMs,
              signal: conn.signal,
              onFirstLine: healthy,
              onEvent: (name, data) => {
                if (name !== "order") return;
                let envelope: unknown;
                try {
                  envelope = JSON.parse(data);
                } catch {
                  log("Refused an order that is not JSON");
                  return;
                }
                void take(envelope);
              },
            });
            await steady(since, "order stream");
          } catch (err) {
            if (!(err instanceof StreamHeldBack)) throw err;
            mode = "poll";
            log("The event stream is held back on the way to the panel: using long polling.");
          }
        } else {
          const body = (await client.json(RUNNER_ROUTES.orders, { after }, {
            signal: conn.signal,
            timeoutMs: t.pollTimeoutMs,
          })) as { orders?: unknown };
          if (!Array.isArray(body.orders)) throw new Error("The panel's orders are not well-formed");
          healthy();
          // Carried out side by side, as from the stream: a long deploy does
          // not hold up a console line. Asked for again only above the highest.
          for (const envelope of body.orders.slice(0, 256)) {
            const id = orderIdOf(envelope);
            if (id !== null && id > after) after = id;
            void take(envelope);
          }
          if (body.orders.length === 0) await steady(since, "long poll");
        }
      }
    } catch (err) {
      if (!conn.signal.aborted) failure = err;
    } finally {
      clearInterval(heartbeat);
      clearInterval(pump);
      reporter.setConnected(false);
      // The panel ends this node's streams when it connects again.
      streams.stopAll();
      clearTimeout(renewTimer);
      clearTimeout(expiry);
      held = [];
      conn.abort();
      signal.removeEventListener("abort", stop);
      client.setSession(null);
    }
    if (failure && !signal.aborted) throw failure;
  }

  // The pause before connecting again grows with every connection that
  // failed, and starts small again only once a connection worked.
  const reconnecting = new Backoff(t.backoffMinMs, t.backoffMaxMs);
  while (!signal.aborted) {
    try {
      const session = await openSession();
      log(`Connected to ${store.state.panelUrl} as node "${store.state.nodeName}".`);
      await connection(session, () => reconnecting.reset());
    } catch (err) {
      if (signal.aborted) break;
      if (err instanceof PanelRefused) {
        log(`${err.message} Trying again in ${Math.round(t.refusedWaitMs / 1000)} s.`);
        await sleep(t.refusedWaitMs, signal);
        continue;
      }
      if (err instanceof PanelError && err.status === 403) {
        log(`The panel refuses this node (revoked?): ${err.message}. Trying again in ${Math.round(t.refusedWaitMs / 1000)} s.`);
        await sleep(t.refusedWaitMs, signal);
        continue;
      }
      const pause = reconnecting.next();
      log(`Connection to the panel lost: ${message(err)}. Trying again in ${(pause / 1000).toFixed(1)} s.`);
      await sleep(pause, signal);
    }
  }
}
