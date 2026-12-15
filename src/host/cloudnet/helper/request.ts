import { fail, object, ProtocolError } from "../../protocol/check";
import { parsePortList, parsePortSpec, type PortList } from "../../protocol/cloudnet";

/**
 * What the CloudNet runner may ask of the root helper, one request per
 * connection, as one line of JSON, and what the helper answers, as one line
 * of JSON. The helper runs as root: it takes exactly these four verbs and
 * their fields, and nothing it is sent ever names a path, a program or an
 * argument beyond a port number and tcp or udp.
 *
 *   {"verb":"restart"}                              → {"ok":true,"state":"restarting"}
 *   {"verb":"ports"}                                → {"ok":true,"ports":<PortList>}
 *   {"verb":"openPort","port":<n>,"proto":"tcp"}    → {"ok":true,"ports":<PortList>}
 *   {"verb":"closePort","port":<n>,"proto":"udp"}   → {"ok":true,"ports":<PortList>}
 *   anything refused or failed                      → {"ok":false,"code":"…","message":"…"}
 *
 * Pure: the helper and the runner both read it.
 */

export type HelperRequest =
  | { verb: "restart" }
  | { verb: "ports" }
  | { verb: "openPort"; port: number; proto: "tcp" | "udp" }
  | { verb: "closePort"; port: number; proto: "tcp" | "udp" };

export type HelperAnswer =
  | { ok: true; ports?: PortList; state?: "restarting" }
  | { ok: false; code: string; message: string };

/** A request line, without its line break: at most this many bytes. */
export const HELPER_LINE_MAX = 4096;
/** An answer line: a port list is a few KiB at most. */
export const HELPER_ANSWER_MAX = 64 * 1024;
/** An error message in an answer: at most this many characters. */
export const ANSWER_MESSAGE_MAX = 1000;
/**
 * The most one helper instance runs: its unit's RuntimeMaxSec (90, Task 16).
 * Reading the request (5 s), waiting for the port book's lock (10 s), `ufw
 * allow` and, when that fails, `ufw delete` (30 s each), and 15 s to spare.
 * The runner holds its next request back until the connection of the one
 * before is closed, and never longer than this.
 */
export const HELPER_RUNTIME_MAX_MS = 90_000;
const CODE = /^[A-Z][A-Z_]{0,63}$/;

function json(line: string, max: number): unknown {
  if (typeof line !== "string") fail("Not a line");
  if (Buffer.byteLength(line) > max) fail(`A line of more than ${max} bytes`);
  try {
    return JSON.parse(line);
  } catch {
    throw new ProtocolError("Not JSON");
  }
}

/** The request in `line`: exactly one of the four verbs, with exactly its fields. Throws a ProtocolError otherwise. */
export function parseHelperRequest(line: string): HelperRequest {
  const value = json(line, HELPER_LINE_MAX);
  const verb = object(value, ["verb"], ["port", "proto"]).verb;
  switch (verb) {
    case "restart":
    case "ports":
      object(value, ["verb"]);
      return { verb };
    case "openPort":
    case "closePort": {
      const o = object(value, ["verb", "port", "proto"]);
      return { verb, ...parsePortSpec({ port: o.port, proto: o.proto }) };
    }
    default:
      fail("Not a verb the helper takes");
  }
}

/** The helper's answer in `line`, checked field by field. Throws a ProtocolError otherwise. */
export function parseHelperAnswer(line: string): HelperAnswer {
  const value = json(line, HELPER_ANSWER_MAX);
  const ok = object(value, ["ok"], ["ports", "state", "code", "message"]).ok;
  if (ok === true) {
    const o = object(value, ["ok"], ["ports", "state"]);
    const answer: HelperAnswer = { ok: true };
    if (o.ports !== undefined) answer.ports = parsePortList(o.ports);
    if (o.state !== undefined) {
      if (o.state !== "restarting") fail("Not a state the helper answers");
      answer.state = "restarting";
    }
    return answer;
  }
  if (ok === false) {
    const o = object(value, ["ok", "code", "message"]);
    if (typeof o.code !== "string" || !CODE.test(o.code)) fail("Not an error code");
    if (typeof o.message !== "string" || o.message.length > ANSWER_MESSAGE_MAX) fail("Not an error message");
    return { ok: false, code: o.code, message: o.message };
  }
  fail("Not an answer of the helper");
}
