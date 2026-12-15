import { RunningJobs, trackJobs } from "./jobs";
import { RUNNER_ROUTES } from "../protocol/messages";
import type { Host } from "../types";
import { Autonomy } from "./autonomy";
import { channelTiming, runChannel, type ChannelSetup, type Timing } from "./channel";
import type { PanelClient } from "./client";
import { EventReporter } from "./events";
import type { UpdaterApi } from "./handlers";
import { OrderHandler } from "./orders";
import { RunnerStreams } from "./streams";
import { RunnerTransfers, type TransferTiming } from "./transfer";

/**
 * The servers runner's life: the connection to the panel (channel.ts), and
 * what a node that runs servers does besides: its host (Docker, behind the
 * guard), what it does alone (autonomy.ts), its host's events, the streams
 * the panel follows, its backup jobs, the hostname routing and the
 * firewall's list of ports. All of it is set up once the runner's state and
 * key are loaded, before its first request to the panel; nothing of it on a
 * runner that is not enrolled.
 */

export { Backoff, followAddress, olderPanel, PanelRefused, type Timing } from "./channel";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The runner's own clock: monotonic. */
const monotonic = () => performance.now();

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
  const t = channelTiming(options.timing);
  /** The servers part, once the channel has loaded the runner's state. */
  let servers: ServersPart | null = null;
  await runChannel({
    stateDir: options.stateDir,
    fetch: options.fetch,
    signal: options.signal,
    timing: options.timing,
    log: options.log,
    onSession: options.onSession,
    takeOff: "remove this runner (docker rm -f aethera-runner; docker volume rm aethera-runner)",
    orders: async (setup) => {
      servers = await serversPart(options, setup, t);
      return servers.handler;
    },
    onConnected: () => servers?.connected(),
    onDisconnected: () => servers?.disconnected(),
    push: async (link) => servers?.push(link),
    onStopped: async () => servers?.stopped(),
  });
}

interface ServersPart {
  handler: OrderHandler;
  connected(): void;
  disconnected(): void;
  push(link: { client: PanelClient; signal: AbortSignal }): Promise<void>;
  stopped(): Promise<void>;
}

async function serversPart(
  options: Parameters<typeof runRunner>[0],
  setup: ChannelSetup,
  t: Timing,
): Promise<ServersPart> {
  const { store, client, ownSession, signal, log } = setup;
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
  const handler = new OrderHandler({
    nodeId: store.state.nodeId,
    panelPublicKey: store.state.panelPublicKey,
    store,
    ownSession,
    host,
    streams,
    autonomy,
    jobs,
    transfers: new RunnerTransfers(client, { ...options.transferTiming, signal }),
    updater: options.updater,
    log,
  });

  // Per connection: when stream data and what it did alone were last handed over.
  let lastPush = 0;
  let lastReport = -Infinity;
  return {
    handler,
    // Events, stream data and what it did alone go to the panel while the
    // connection is up. A push that fails loses what it carried (see
    // events.ts); a report is sent again until the panel took it.
    connected() {
      reporter.setConnected(true);
      lastPush = 0;
      lastReport = -Infinity;
    },
    disconnected() {
      reporter.setConnected(false);
      // The panel ends this node's streams when it connects again.
      streams.stopAll();
    },
    async push({ client: panel, signal: conn }) {
      await reporter.flush(async (body) => {
        await panel.request(RUNNER_ROUTES.events, body, { signal: conn, timeoutMs: 15_000 });
      });
      if (streams.hasData() || (streams.ids().length && monotonic() - lastPush >= t.aliveEveryMs)) {
        const data = streams.take();
        lastPush = monotonic();
        const answer = (await panel.json(RUNNER_ROUTES.stream, data, {
          signal: conn,
          timeoutMs: 15_000,
        })) as { unknown?: unknown };
        if (Array.isArray(answer.unknown)) {
          for (const id of answer.unknown.slice(0, 1024)) if (typeof id === "string") streams.stop(id);
        }
      }
      const items = autonomy.pending();
      if (items.length && monotonic() - lastReport >= t.reportEveryMs) {
        lastReport = monotonic();
        const answer = (await panel.json(RUNNER_ROUTES.report, { items }, {
          signal: conn,
          timeoutMs: 15_000,
        })) as { taken?: unknown };
        if (Array.isArray(answer.taken)) {
          await autonomy.taken(answer.taken.filter((id): id is string => typeof id === "string"));
          log(`Reported to the panel what this runner did alone (${items.length}).`);
        }
      }
    },
    async stopped() {
      await booting;
      await autonomy.settled();
    },
  };
}
