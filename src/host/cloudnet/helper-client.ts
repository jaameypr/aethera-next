import net from "node:net";
import { HELPER_ANSWER_MAX, parseHelperAnswer, type HelperAnswer, type HelperRequest } from "./helper/request";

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
 */

export const HELPER_SOCKET = "/run/aethera-cloudnet-helper.sock";
/** One attempt: the helper takes up to 5 s to read, 30 s for ufw. */
const TIMEOUT_MS = 35_000;
/** All attempts together: the panel waits 60 s for the order. */
const TOTAL_MAX_MS = 40_000;
const RETRIES = 2;
const RETRY_PAUSE_MS = 1000;

type Attempt =
  | { kind: "answer"; answer: HelperAnswer }
  | { kind: "notThere"; message: string }
  | { kind: "failed"; message: string };

/** Only the fields of the verb, whatever else the object holds. */
function lineOf(r: HelperRequest): string {
  const sent = r.verb === "openPort" || r.verb === "closePort" ? { verb: r.verb, port: r.port, proto: r.proto } : { verb: r.verb };
  return `${JSON.stringify(sent)}\n`;
}

function attempt(socketPath: string, line: string, timeoutMs: number): Promise<Attempt> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    let bytes = 0;
    let connected = false;
    let settled = false;
    const socket = net.createConnection(socketPath);
    const done = (result: Attempt) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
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
      () => done({ kind: "failed", message: `The CloudNet helper did not answer within ${Math.round(timeoutMs / 1000)} s` }),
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
}

export async function askHelper(
  r: HelperRequest,
  o: { socketPath?: string; timeoutMs?: number } = {},
): Promise<HelperAnswer> {
  const socketPath = o.socketPath ?? (process.env.AETHERA_CLOUDNET_HELPER_SOCKET || HELPER_SOCKET);
  const timeoutMs = o.timeoutMs ?? TIMEOUT_MS;
  const deadline = Date.now() + TOTAL_MAX_MS;
  const line = lineOf(r);
  for (let tries = 0; ; tries++) {
    const result = await attempt(socketPath, line, Math.max(1, Math.min(timeoutMs, deadline - Date.now())));
    if (result.kind === "answer") return result.answer;
    if (result.kind === "notThere" && tries < RETRIES && deadline - Date.now() > RETRY_PAUSE_MS) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
      continue;
    }
    return { ok: false, code: "HELPER_UNREACHABLE", message: result.message };
  }
}
