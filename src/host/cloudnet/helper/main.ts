import type { Readable, Writable } from "node:stream";
import { isHostError } from "../../errors";
import { ProtocolError } from "../../protocol/check";
import type { CloudnetConfig } from "../config";
import { portList } from "../port-rules";
import type { PortBook } from "./ports";
import {
  ANSWER_MESSAGE_MAX,
  HELPER_LINE_MAX,
  parseHelperRequest,
  type HelperAnswer,
  type HelperRequest,
} from "./request";
import type { HelperSystem } from "./system";

/**
 * The root helper (`aethera-runner helper`): started by systemd as root for
 * one connection to its socket (root:aethera-runner 0660), with that
 * connection as its stdin and stdout. It reads one request line, carries it
 * out, answers one JSON line, and ends.
 *
 * It trusts nothing it is sent: the request is checked field by field, the
 * port rules are checked here against the config root wrote, and only the
 * ports in its own book are ever closed. Its stdout carries the answer
 * alone; its log goes to stderr (the journal).
 */

/** How long the helper waits for the request line. */
export const HELPER_READ_TIMEOUT_MS = 5000;

/** A request refused before it was read whole: too long, too late, or none at all. */
class NotRead extends Error {
  constructor(
    readonly code: "REFUSED" | "TIMEOUT",
    message: string,
  ) {
    super(message);
  }
}

/** The first line of `input` (or all of it, if it ends first), as text: at most `max` bytes before its line break. */
function readLine(input: Readable, max: number, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let bytes = 0;
    const finish = (err: Error | null, line?: string) => {
      clearTimeout(timer);
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onError);
      input.pause();
      if (err) reject(err);
      else resolve(line!);
    };
    const onData = (chunk: Buffer | string) => {
      const part = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      const at = part.indexOf(0x0a);
      if (at >= 0) {
        if (bytes + at > max) return finish(new NotRead("REFUSED", `A request line of more than ${max} bytes`));
        parts.push(part.subarray(0, at));
        return finish(null, Buffer.concat(parts).toString("utf-8"));
      }
      bytes += part.length;
      if (bytes > max) return finish(new NotRead("REFUSED", `A request line of more than ${max} bytes`));
      parts.push(part);
    };
    const onEnd = () => {
      if (!bytes) return finish(new NotRead("REFUSED", "No request"));
      finish(null, Buffer.concat(parts).toString("utf-8"));
    };
    const onError = (err: Error) => finish(new NotRead("REFUSED", `The request could not be read: ${err.message}`));
    const timer = setTimeout(
      () => finish(new NotRead("TIMEOUT", `No request line within ${timeoutMs / 1000} s`)),
      timeoutMs,
    );
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onError);
  });
}

function failure(err: unknown): HelperAnswer {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, ANSWER_MESSAGE_MAX) || "Failed";
  if (err instanceof NotRead) return { ok: false, code: err.code, message };
  if (isHostError(err)) return { ok: false, code: err.code, message };
  if (err instanceof ProtocolError) return { ok: false, code: "REFUSED", message };
  return { ok: false, code: "HOST_MESSAGE", message };
}

function describe(r: HelperRequest | null): string {
  if (!r) return "A request";
  return r.verb === "openPort" || r.verb === "closePort" ? `${r.verb} ${r.port}/${r.proto}` : r.verb;
}

export async function runHelper(o: {
  input: Readable;
  output: Writable;
  /** The CloudNet config root wrote (its reserved ports). */
  config: () => Promise<CloudnetConfig>;
  /** The helper's book of the ports it opened. */
  book: () => Promise<PortBook>;
  system: HelperSystem;
  log: (line: string) => void;
}): Promise<void> {
  // The runner may hang up at any time (its own timeout ran out): that ends
  // nothing the helper began, and its answer then goes nowhere.
  const hungUp = () => {};
  o.input.on("error", hungUp);
  o.output.on("error", hungUp);
  let request: HelperRequest | null = null;
  let answer: HelperAnswer;
  try {
    request = parseHelperRequest(await readLine(o.input, HELPER_LINE_MAX, HELPER_READ_TIMEOUT_MS));
    answer = await carryOut(request, o);
  } catch (err) {
    answer = failure(err);
  }
  o.log(`${describe(request)}: ${answer.ok ? "done" : `${answer.code}: ${answer.message}`}`);
  await new Promise<void>((resolve) => {
    o.output.once("error", () => resolve());
    o.output.end(`${JSON.stringify(answer)}\n`, () => resolve());
  });
}

async function carryOut(
  r: HelperRequest,
  o: { config: () => Promise<CloudnetConfig>; book: () => Promise<PortBook>; system: HelperSystem },
): Promise<HelperAnswer> {
  switch (r.verb) {
    case "restart":
      await o.system.restartCloudnet();
      return { ok: true, state: "restarting" };
    case "ports": {
      const [c, book] = await Promise.all([o.config(), o.book()]);
      return { ok: true, ports: portList(c, book.opened) };
    }
    case "openPort": {
      const [c, book] = await Promise.all([o.config(), o.book()]);
      return { ok: true, ports: await book.open({ port: r.port, proto: r.proto }, c, o.system) };
    }
    case "closePort": {
      const [c, book] = await Promise.all([o.config(), o.book()]);
      return { ok: true, ports: await book.close({ port: r.port, proto: r.proto }, c, o.system) };
    }
  }
}
