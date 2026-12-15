import net from "node:net";
import {
  HELPER_ANSWER_MAX,
  helperRuntimeMaxMs,
  parseHelperAnswer,
  type HelperAnswer,
  type HelperRequest,
} from "./helper/request";

/**
 * How the CloudNet runner reaches the root helper: one request per
 * connection to its socket (root:aethera-runner 0660, so only the runner's
 * user connects), one answer line back. The runner never runs a program
 * itself.
 *
 * A socket that is not there or refuses the connection (systemd starting
 * up) is tried twice more, a second apart: nothing was sent then. Once the
 * request is sent it is never sent again. Whatever goes wrong comes back as
 * an answer with the code HELPER_UNREACHABLE.
 *
 * A helper the runner stopped waiting for may still be at work (it finishes
 * what it began). So the connection is kept until the helper closes it, at
 * most helperRuntimeMaxMs of its verb (the helper is ended by then), and
 * `closed` says when: the runner sends no other request before.
 *
 * `closed` is the connection's end, not the helper's: a helper that has
 * answered still runs until it exits, and systemd counts it until it has
 * reaped it. So the socket lets two helpers run at once (MaxConnections=2),
 * or the next request, sent the moment an answer came, would be dropped;
 * the port book's lock (helper/lock.ts) keeps the two apart.
 */

export const HELPER_SOCKET = "/run/aethera-cloudnet-helper.sock";
/** One attempt: the helper takes up to 5 s to read, 30 s for ufw. */
const TIMEOUT_MS = 35_000;
/** All attempts together, the most a request takes the runner: the panel waits 60 s for the order. */
export const HELPER_ASK_MAX_MS = 40_000;
/**
 * A request that waited for its turn goes out only with this much of its
 * HELPER_ASK_MAX_MS left: a request sent with less would likely run out
 * while the helper still carries it out, and its outcome be unknown. With
 * less left it is refused unsent, and the panel knows nothing changed.
 */
export const HELPER_SEND_MIN_MS = 15_000;
/**
 * The same two for an update: its answer comes once the helper has copied
 * and hashed the new runner (up to 256 MiB), which a slow disk takes its
 * time for.
 */
export const HELPER_UPDATE_ASK_MAX_MS = 90_000;
export const HELPER_UPDATE_SEND_MIN_MS = 60_000;
/** The same two for a cluster's verbs: the peers of a large one are dozens of firewall rules. */
export const HELPER_WIREGUARD_ASK_MAX_MS = 80_000;
export const HELPER_WIREGUARD_SEND_MIN_MS = 45_000;
const CLUSTER_VERBS: ReadonlySet<HelperRequest["verb"]> = new Set([
  "cluster",
  "wireguard",
  "wireguardKeep",
  "wireguardOff",
  "clusterConfig",
  "clusterLocal",
  "stopCloudnet",
]);

/** How long a request may take the runner, and how much of that must be left when its turn comes. */
export function askLimits(r: HelperRequest): { maxMs: number; sendMinMs: number } {
  if (CLUSTER_VERBS.has(r.verb)) return { maxMs: HELPER_WIREGUARD_ASK_MAX_MS, sendMinMs: HELPER_WIREGUARD_SEND_MIN_MS };
  return r.verb === "update"
    ? { maxMs: HELPER_UPDATE_ASK_MAX_MS, sendMinMs: HELPER_UPDATE_SEND_MIN_MS }
    : { maxMs: HELPER_ASK_MAX_MS, sendMinMs: HELPER_SEND_MIN_MS };
}

const RETRIES = 2;
const RETRY_PAUSE_MS = 1000;

/** The helper's answer, and when its connection was closed: at once after an answer, later after a timeout. */
export interface HelperCall {
  answer: HelperAnswer;
  closed: Promise<void>;
}

type Attempt =
  | { kind: "answer"; answer: HelperAnswer }
  | { kind: "notThere"; message: string }
  | { kind: "failed"; message: string };

/** Only the fields of the verb, whatever else the object holds. */
function lineOf(r: HelperRequest): string {
  const sent =
    r.verb === "openPort" || r.verb === "closePort"
      ? { verb: r.verb, port: r.port, proto: r.proto }
      : r.verb === "update"
        ? { verb: r.verb, version: r.version }
        : r.verb === "updateCloudnet"
          ? { verb: r.verb, id: r.id, version: r.version }
          : r.verb === "wireguard"
            ? { verb: r.verb, address: r.address, range: r.range, peers: r.peers }
            : r.verb === "wireguardKeep"
              ? { verb: r.verb, peers: r.peers }
              : r.verb === "clusterConfig"
                ? { verb: r.verb, clusterId: r.clusterId, self: r.self, nodes: r.nodes, restart: r.restart }
                : { verb: r.verb };
  return `${JSON.stringify(sent)}\n`;
}

function attempt(socketPath: string, line: string, timeoutMs: number, holdMaxMs: number): { result: Promise<Attempt>; closed: Promise<void> } {
  let closedNow!: () => void;
  const closed = new Promise<void>((resolve) => (closedNow = resolve));
  const result = new Promise<Attempt>((resolve) => {
    const parts: Buffer[] = [];
    let bytes = 0;
    let connected = false;
    let settled = false;
    let hold: NodeJS.Timeout | undefined;
    const socket = net.createConnection(socketPath);
    socket.on("close", () => {
      clearTimeout(hold);
      closedNow();
    });
    const done = (result: Attempt, keep = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (keep) {
        // The helper may still be at work: its end closes the connection.
        socket.removeAllListeners("data");
        socket.resume();
        hold = setTimeout(() => socket.destroy(), holdMaxMs);
      } else {
        socket.destroy();
      }
      resolve(result);
    };
    const read = (text: string) => {
      try {
        done({ kind: "answer", answer: parseHelperAnswer(text) });
      } catch (err) {
        done({ kind: "failed", message: `The CloudNet helper's answer is not one: ${err instanceof Error ? err.message : String(err)}` });
      }
    };
    const timer = setTimeout(
      () => done({ kind: "failed", message: `The CloudNet helper did not answer within ${Math.round(timeoutMs / 1000)} s` }, connected),
      timeoutMs,
    );
    socket.on("connect", () => {
      connected = true;
      // Not ended: the helper answers on the same connection.
      socket.write(line);
    });
    socket.on("data", (chunk: Buffer) => {
      const at = chunk.indexOf(0x0a);
      if (at >= 0) {
        parts.push(chunk.subarray(0, at));
        return read(Buffer.concat(parts).toString("utf-8"));
      }
      bytes += chunk.length;
      if (bytes > HELPER_ANSWER_MAX) return done({ kind: "failed", message: "The CloudNet helper's answer is too long" });
      parts.push(chunk);
    });
    socket.on("end", () => {
      if (!parts.length) return done({ kind: "failed", message: "The CloudNet helper ended the connection without an answer" });
      read(Buffer.concat(parts).toString("utf-8"));
    });
    socket.on("error", (err: NodeJS.ErrnoException) => {
      const code = err.code ?? "error";
      if (!connected && (code === "ECONNREFUSED" || code === "ENOENT")) {
        return done({ kind: "notThere", message: `The CloudNet helper's socket does not take connections (${code})` });
      }
      done({ kind: "failed", message: `The CloudNet helper could not be asked (${code})` });
    });
  });
  return { result, closed };
}

/**
 * One request to the root helper: its answer within `totalMs` (by default
 * and at most its verb's, askLimits), and when its connection was closed.
 */
export async function askHelper(
  r: HelperRequest,
  o: { socketPath?: string; timeoutMs?: number; totalMs?: number; holdMaxMs?: number } = {},
): Promise<HelperCall> {
  const socketPath = o.socketPath ?? (process.env.AETHERA_CLOUDNET_HELPER_SOCKET || HELPER_SOCKET);
  const { maxMs } = askLimits(r);
  const timeoutMs = o.timeoutMs ?? (r.verb === "update" || CLUSTER_VERBS.has(r.verb) ? maxMs : TIMEOUT_MS);
  const holdMaxMs = o.holdMaxMs ?? helperRuntimeMaxMs(r);
  const deadline = Date.now() + Math.min(o.totalMs ?? maxMs, maxMs);
  const line = lineOf(r);
  for (let tries = 0; ; tries++) {
    const { result, closed } = attempt(socketPath, line, Math.max(1, Math.min(timeoutMs, deadline - Date.now())), holdMaxMs);
    const outcome = await result;
    if (outcome.kind === "answer") return { answer: outcome.answer, closed };
    if (outcome.kind === "notThere" && tries < RETRIES && deadline - Date.now() > RETRY_PAUSE_MS) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
      continue;
    }
    return { answer: { ok: false, code: "HELPER_UNREACHABLE", message: outcome.message }, closed };
  }
}
