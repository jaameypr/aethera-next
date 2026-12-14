import { RunningJobs, trackJobs } from "./jobs";
import { randomBytes } from "node:crypto";
import { b64url } from "../protocol/codec";
import { signBytes, verifyBytes } from "../protocol/keys";
import {
  acceptGeneration,
  FIRST_LINE_TIMEOUT_MS,
  HEARTBEAT_EVERY_MS,
  LONG_POLL_HOLD_MS,
  ORDER_HEADER,
  READ_TIMEOUT_MS,
  PROTOCOL,
  RUNNER_ROUTES,
  SESSION_RENEW_MS,
  STREAM_ALIVE_EVERY_MS,
  statement,
  type Answer,
} from "../protocol/messages";
import type { Host } from "../types";
import {
  newerAnnouncement,
  PanelRefused,
  POINT_FILE,
  readPoint,
  removePoint,
  switchedTo,
} from "./address";
import { Autonomy } from "./autonomy";
import { PanelClient, PanelError } from "./client";
import { EventReporter } from "./events";
import type { UpdaterApi } from "./handlers";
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
 *
 * When the panel moved (design 6.9) the runner finds it at another address:
 * one the panel announced, or the one it talked to before it switched
 * (address.ts), tried once the address it talks to failed a few times in a
 * row; or one the owner pointed it to on the node, tried first.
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
  /** Attempts at the panel's address that failed in a row before its other addresses are tried. */
  switchAfterFailures: number;
  /** How long a runner that is stopped waits for the orders it is carrying out (a pull may hang). */
  stopWaitMs: number;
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
  switchAfterFailures: 3,
  stopWaitMs: 10_000,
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

export { PanelRefused };

/**
 * The state after switching to an announced address at once, if the
 * announcement is one newerAnnouncement takes (address.ts). The state it
 * returns is to be saved. The runner itself does not switch at once: it
 * keeps an announced address as another one (`node.announce`) and switches
 * only when the address it talks to stops answering.
 */
export function followAddress(state: RunnerState, signed: unknown): RunnerState {
  const announcement = newerAnnouncement(state, signed);
  return {
    ...switchedTo(state, announcement.url, announcement.generation),
    lastAnnouncement: { generation: announcement.generation, issuedAt: announcement.issuedAt },
  };
}

/**
 * Whether a failed attempt says the panel is not (or no longer) at the
 * address: nothing answered, a server error or something that is not the
 * panel (no such route, no JSON), a connection that went silent, or a panel
 * of a lower generation. Not: a panel that answered and refused something (a
 * session it lost, a revoked node, too many requests), nor a challenge
 * another key signed.
 */
function againstAddress(err: unknown): boolean {
  if (err instanceof PanelRefused) return err.lowerGeneration;
  if (err instanceof PanelError) return err.status < 400 || err.status === 404 || err.status >= 500;
  return true;
}

/**
 * Whether the panel refused the session for a field it does not know: a
 * panel of before the protocol number (PROTOCOL 2) refuses the `protocol`
 * this runner sends.
 */
export function olderPanel(err: unknown): boolean {
  return err instanceof PanelError && err.status === 400 && /Unexpected field "protocol"/.test(err.message);
}

/**
 * How the generation a panel shows is held against the highest this runner
 * has seen: at its own address it is not lower, and a higher one is kept; at
 * another address it is higher, or the runner does not switch there (one of
 * the same generation could be a copy of the panel); at an address the owner
 * pointed it to by hand it is not lower.
 */
type GenerationRule = "own" | "higher" | "notLower";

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
  /** The panel's generation, as its challenge showed it. */
  generation: number;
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
  /** Its own image and its update (self-update.ts): none outside a container, nor in a test. */
  updater?: UpdaterApi;
  /** Hostname routing of this host: started once, before the first connection (a failure is logged, the runner goes on). */
  routing?: { start(): Promise<void> };
  /** The list of ports for the node's firewall (ports.json): started once, right after the routing (a failure is logged, the runner goes on). */
  firewall?: { start(): Promise<void> };
  /** Called once the panel took a session: the new runner of an update says it is up (self-update.ts). */
  onSession?: () => Promise<void>;
}): Promise<void> {
  const t = { ...DEFAULT_TIMING, ...options.timing };
  const onSession = options.onSession;
  /** What a session set off that writes to the state folder: waited for when the runner stops. */
  let afterSessions: Promise<unknown> = Promise.resolve();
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
  try {
    await options.routing?.start();
  } catch (err) {
    log(`Routing could not start: ${message(err)}`);
  }
  try {
    await options.firewall?.start();
  } catch (err) {
    log(`Firewall ports could not start: ${message(err)}`);
  }
  const streams = new RunnerStreams();
  const reporter = new EventReporter({ host, autonomy, log });
  void reporter.start();
  signal.addEventListener("abort", () => {
    reporter.stop();
    streams.stopAll();
  });
  // After a boot of the node, the servers on the list are started, whether
  // the panel can be reached or not; the panel hears of it at the next connection.
  const booting = autonomy.bootStart().catch((err) => log(`Going through the list after the boot failed: ${message(err)}`));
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
    updater: options.updater,
    log,
  });
  let mode: "stream" | "poll" = "stream";
  /**
   * Attempts at the address the runner talks to that failed in a row (see
   * againstAddress). At `switchAfterFailures` its other addresses are tried.
   */
  let failed = 0;
  /** The panel's protocol as last said in the log: said again only when it changes. */
  let panelProtocol: unknown = PROTOCOL;
  /** A panel that speaks another protocol serves this runner or not; the panel shows which, the log says why. */
  function notePanelProtocol(said: unknown): void {
    if (said === undefined || said === panelProtocol) return;
    panelProtocol = said;
    if (!Number.isSafeInteger(said)) return;
    log(
      (said as number) < PROTOCOL
        ? `The panel speaks protocol ${String(said)}, this runner ${PROTOCOL}: update the panel, it gives this runner no work until then.`
        : `The panel speaks protocol ${String(said)}, this runner ${PROTOCOL}: the panel asks for an update of this runner.`,
    );
  }

  /**
   * A session for this node, from a challenge the pinned key signed for this
   * request's own nonce, of a generation `rule` takes. With `renew`, asked
   * for with the session the runner holds, which the panel counts as this
   * node's. `via` another address than the runner's own: the runner has not
   * switched there yet (switchTo).
   */
  async function openSession(
    options: { renew?: boolean; via?: PanelClient; rule?: GenerationRule } = {},
  ): Promise<OpenSession> {
    const { renew = false, via = client, rule = "own" } = options;
    const asked = monotonic();
    const nonce = b64url(randomBytes(32));
    const c = (await via.json(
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
    const highest = store.state.highestGeneration;
    if (rule === "higher") {
      if (generation <= highest) {
        throw new PanelRefused(`Its generation ${generation} is not higher than ${highest}, the highest this runner has seen.`);
      }
    } else {
      const accepted = acceptGeneration(highest, generation);
      if (!accepted.ok) {
        throw new PanelRefused(
          `The panel's generation ${generation} is lower than ${highest}, the highest this runner has seen ` +
            "(a panel restored from an older copy?). It is not served.",
          true,
        );
      }
      // At another address it is kept once the runner switched there (switchTo).
      if (rule === "own" && accepted.highest !== highest) {
        await store.update((s) => ({ ...s, highestGeneration: Math.max(s.highestGeneration, accepted.highest) }));
      }
    }
    const s = (await via.json(
      RUNNER_ROUTES.session,
      {
        nodeId: store.state.nodeId,
        nonce,
        challenge: c.challenge,
        signature: signBytes(privateKeyPem!, statement("session", store.state.nodeId, nonce, c.challenge, generation)),
        runnerVersion: RUNNER_VERSION,
        // Never another field here: a newer runner must reach an older panel to be told it is too new.
        protocol: PROTOCOL,
      },
      { auth: renew, signal },
    )) as { token?: unknown; expiresInMs?: unknown; protocol?: unknown };
    const lasts = s.expiresInMs;
    if (typeof s.token !== "string" || !Number.isSafeInteger(lasts) || (lasts as number) < 1 || (lasts as number) > 3600_000) {
      throw new Error("The panel's session is not well-formed");
    }
    notePanelProtocol(s.protocol);
    if (onSession) {
      const said = onSession().catch((err: unknown) => log(`Saying the update is done failed: ${message(err)}`));
      afterSessions = afterSessions.then(() => said);
    }
    // Counted from when the runner asked, so it never outlasts the panel's.
    return { id: nonce, token: s.token, deadline: asked + (lasts as number), generation };
  }

  /**
   * Talks to `url` from now on, where `session` was opened: kept on disk,
   * with the address before as the first other one. The client the transfers
   * use is the same, at its new address.
   */
  async function switchTo(url: string, session: OpenSession, pointed: boolean): Promise<void> {
    const before = store.state.highestGeneration;
    const saved = store.update((s) => switchedTo(s, url, session.generation));
    client.panelUrl = url;
    failed = 0;
    log(
      pointed
        ? `Switched to ${url}, where this node was pointed: it shows the panel's key and generation ${session.generation}, not lower than ${before}.`
        : `Switched to ${url}: it shows the panel's key and generation ${session.generation}, higher than ${before}.`,
    );
    try {
      await saved;
    } catch (err) {
      log(`Could not keep the switch to ${url} on disk: ${message(err)}. It holds until the runner starts again.`);
    }
  }

  /**
   * The address the owner pointed this node to (POINT_FILE), tried before
   * its own at every connection attempt: taken when it shows the pinned key,
   * signed for this request, and a generation not lower than the highest
   * seen; the file is removed then. One that cannot be used is kept for the
   * next attempt. A file that holds no address is removed.
   */
  async function pointedSession(): Promise<OpenSession | null> {
    const pointed = await readPoint(options.stateDir);
    if (!pointed) return null;
    const remove = () =>
      removePoint(options.stateDir).catch((err) => log(`Could not remove ${POINT_FILE}: ${message(err)}`));
    if ("invalid" in pointed) {
      log(`${POINT_FILE} holds no address this runner talks to (${pointed.invalid}): removed.`);
      await remove();
      return null;
    }
    const { url } = pointed;
    if (url === store.state.panelUrl) {
      log(`${POINT_FILE} points to ${url}, the address this runner talks to: removed.`);
      await remove();
      return null;
    }
    try {
      const session = await openSession({ via: new PanelClient(url, options.fetch), rule: "notLower" });
      await switchTo(url, session, true);
      await remove();
      return session;
    } catch (err) {
      if (signal.aborted) throw err;
      log(
        `Could not use ${url}, where this node was pointed: ${message(err)}. ` +
          `${POINT_FILE} is kept for the next attempt; trying ${store.state.panelUrl}.`,
      );
      return null;
    }
  }

  /**
   * Each other address of the panel once, in order: switched to only when it
   * shows the pinned key, signed for this request, and a generation higher
   * than the highest seen. Null when none is.
   */
  async function otherSession(): Promise<OpenSession | null> {
    const others = store.state.otherUrls ?? [];
    if (!others.length) return null;
    log(
      `The panel at ${store.state.panelUrl} failed ${t.switchAfterFailures} times in a row: ` +
        `trying its other addresses (${others.join(", ")}).`,
    );
    for (const url of others) {
      if (signal.aborted) return null;
      try {
        const session = await openSession({ via: new PanelClient(url, options.fetch), rule: "higher" });
        await switchTo(url, session, false);
        return session;
      } catch (err) {
        if (signal.aborted) return null;
        log(`Did not switch to ${url}: ${message(err)}`);
      }
    }
    return null;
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
        const next = await openSession({ renew: true });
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
  // A session opened at another address the runner just switched to: the next connection's.
  let switched: OpenSession | null = null;
  while (!signal.aborted) {
    try {
      const session = switched ?? (await pointedSession()) ?? (await openSession());
      switched = null;
      log(`Connected to ${store.state.panelUrl} as node "${store.state.nodeName}".`);
      await connection(session, () => {
        reconnecting.reset();
        failed = 0;
      });
    } catch (err) {
      switched = null;
      if (signal.aborted) break;
      if (againstAddress(err)) failed++;
      let pause: number;
      if (err instanceof PanelRefused) {
        pause = t.refusedWaitMs;
        log(`${err.message} Trying again in ${Math.round(pause / 1000)} s.`);
      } else if (olderPanel(err)) {
        // It answers, but does not know what this runner sends: trying often changes nothing.
        pause = t.refusedWaitMs;
        log(
          `The panel at ${store.state.panelUrl} is older than this runner (${RUNNER_VERSION}): it does not take this runner's session. ` +
            `Update the panel first. Trying again in ${Math.round(pause / 1000)} s.`,
        );
      } else if (err instanceof PanelError && err.status === 403) {
        pause = t.refusedWaitMs;
        log(`The panel refuses this node (revoked?): ${err.message}. Trying again in ${Math.round(pause / 1000)} s.`);
      } else {
        pause = reconnecting.next();
        log(`Connection to the panel lost: ${message(err)}. Trying again in ${(pause / 1000).toFixed(1)} s.`);
      }
      if (failed >= t.switchAfterFailures) {
        failed = 0;
        switched = await otherSession();
        if (switched) continue;
      }
      await sleep(pause, signal);
    }
  }
  // Stopped: what it began is done before it returns, so nothing writes to
  // its state folder after (a test removes the folder then).
  await handler.idle(t.stopWaitMs);
  await Promise.allSettled([booting, afterSessions]);
  await store.settled();
  await autonomy.settled();
}
