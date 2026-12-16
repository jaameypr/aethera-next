import type { Readable, Writable } from "node:stream";
import { isHostError } from "../../errors";
import { ProtocolError } from "../../protocol/check";
import { ALIVE_EVERY_MS, BodyFailed, ConnectionBroken, Incoming, line, sendBody, whileAtWork, write, type BodyEnd } from "./frames";
import { plainError, ServiceFiles } from "./operations";
import { FILES_LINE_MAX, parseFilesRequest, type FilesRequest } from "./request";

/**
 * The files helper (`aethera-runner files %i`): started by systemd as the
 * user `cloudnet` for one connection to its socket (root:aethera-runner
 * 0660), with that connection as its stdin and stdout. It checks who
 * connected (helper/peer.ts), reads one request, does it on the folder of
 * one static service (operations.ts), answers, and ends.
 *
 * It is the other way round from the root helper: this one has fewer rights
 * than who asks. The runner holds the panel's session and the REST user's
 * password and never touches a file plugins can write; this helper touches
 * nothing else, and holds no secret.
 */

/** How long it waits for the request, and for the next bytes of a body: the panel's pieces may take their time. */
const REQUEST_WAIT_MS = 10_000;
const BODY_IDLE_MS = 45 * 60_000;
/** The bytes of a body still on their way when it was refused in the middle are read, or the refusal would not arrive. */
const DRAIN_MS = 10_000;

function failure(err: unknown): { code: string; message: string } {
  const plain = plainError(err);
  const message = (plain instanceof Error ? plain.message : String(plain)).slice(0, 400) || "It failed";
  if (isHostError(plain)) return { code: plain.code, message };
  if (plain instanceof ProtocolError) return { code: "REFUSED", message };
  return { code: "HOST_MESSAGE", message };
}

export async function runFilesHelper(o: {
  input: Readable;
  output: Writable;
  /** Why the connection's peer is not served, or null: asked before a byte is read. */
  admit: () => Promise<string | null>;
  /** CloudNet's folder, from the config root wrote. */
  root: () => Promise<string>;
  log: (line: string) => void;
  /** For tests: how often it says that it is still at work. */
  aliveMs?: number;
}): Promise<void> {
  // The runner may hang up at any time: what is under way then fails by itself.
  const hungUp = () => {};
  o.input.on("error", hungUp);
  o.output.on("error", hungUp);
  const refusal = await o.admit().catch((err: unknown) => `The helper's peer could not be checked: ${String(err)}`);
  if (refusal !== null) {
    o.log(`refused a connection: ${refusal}`);
    await write(o.output, line({ ok: false, code: "REFUSED", message: refusal })).catch(() => {});
    return ended(o.output);
  }
  const incoming = new Incoming(o.input, BODY_IDLE_MS);
  let what = "a request";
  let bodyAsked = false;
  const aliveMs = o.aliveMs ?? ALIVE_EVERY_MS;
  let quiet = () => {};
  try {
    const request = parseFilesRequest(await incoming.line(FILES_LINE_MAX, REQUEST_WAIT_MS));
    what = describe(request);
    quiet = whileAtWork(o.output, () => line({ alive: true }), aliveMs);
    const files = new ServiceFiles(await o.root());
    await carryOut(files, request, incoming, o.output, { bodyAsked: () => (bodyAsked = true), quiet: () => quiet(), aliveMs });
    quiet();
    o.log(`${what}: done`);
  } catch (err) {
    quiet();
    const { code, message } = failure(err);
    o.log(`${what}: ${code}: ${message}`);
    // After a body that broke off in the middle its end has said so already, and nobody reads this.
    await write(o.output, line({ ok: false, code, message })).catch(() => {});
    if (bodyAsked && !(err instanceof ConnectionBroken) && !(err instanceof BodyFailed)) await drain(o.input);
  }
  await ended(o.output);
}

/** Ends the connection once everything written to it is out: the process ends right after. */
function ended(output: Writable): Promise<void> {
  return new Promise((resolve) => {
    if (output.destroyed) return resolve();
    output.once("close", resolve);
    output.once("error", () => resolve());
    output.end(() => resolve());
  });
}

/** For the node's journal: the path as one plain line. */
function describe(r: FilesRequest): string {
  const place = r.op === "links" ? `${r.prefix}/${r.name}` : "service" in r ? r.service : "";
  const of = "path" in r ? `${place}/${r.path.join("/")}` : place;
  return `${r.op} ${of.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?")}`;
}

function drain(input: Readable): Promise<void> {
  return new Promise((resolve) => {
    if (input.destroyed || input.readableEnded) return resolve();
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, DRAIN_MS);
    input.once("close", done);
    input.once("end", done);
    input.resume();
  });
}

async function carryOut(
  files: ServiceFiles,
  r: FilesRequest,
  incoming: Incoming,
  output: Writable,
  o: { bodyAsked: () => void; quiet: () => void; aliveMs: number },
): Promise<void> {
  const answer = (more: object = {}) => write(output, line({ ok: true, ...more }));
  /** The answer that comes before a body: what is said after it is the body's. */
  const answerWith = async (more: object, bytes: AsyncIterable<Uint8Array>) => {
    o.quiet();
    await answer(more);
    return sendBody(output, bytes, failure, o.aliveMs);
  };
  /** The body, once the runner was told to send it. */
  async function* body(): AsyncGenerator<Buffer, BodyEnd> {
    o.bodyAsked();
    await answer({ go: true });
    return yield* incoming.body();
  }
  switch (r.op) {
    case "list":
      return answer(await files.list(r.service, r.path));
    case "read": {
      const { size, bytes, close } = await files.read(r.service, r.path, r.text);
      return answerWith({ size }, bytes).finally(close);
    }
    case "write":
      await files.write(r.service, r.path, body(), r.seen);
      return answer();
    case "mkdir":
      await files.mkdir(r.service, r.path);
      return answer();
    case "rename":
      await files.rename(r.service, r.path, r.to);
      return answer();
    case "remove":
      await files.remove(r.service, r.path);
      return answer();
    case "measure":
      return answer(await files.measure(r.service));
    case "free":
      return answer({ free: await files.free(r.service) });
    case "working":
      return answer({ processes: await files.working(r.service) });
    case "pack":
      return answerWith({}, await files.pack(r.service, r.path, r.backup));
    case "unpack":
      return answer(await files.unpack(r.service, r.backup, body(), r.limits));
    case "swap":
      await files.swap(r.service, r.backup);
      return answer();
    case "swapBack":
      await files.swapBack(r.service, r.backup);
      return answer();
    case "settle":
      await files.settle(r.service, r.backup);
      return answer();
    case "clear":
      await files.clear();
      return answer();
    case "links":
      return answer(await files.links(r));
  }
}
