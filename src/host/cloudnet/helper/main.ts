import type { Readable, Writable } from "node:stream";
import { HostError, isHostError } from "../../errors";
import { ProtocolError } from "../../protocol/check";
import type { CloudnetConfig } from "../config";
import { portList } from "../port-rules";
import type { ClusterKeeper } from "./cluster";
import { PortBook } from "./ports";
import {
  ANSWER_MESSAGE_MAX,
  HELPER_LINE_MAX,
  parseHelperRequest,
  type HelperAnswer,
  type HelperRequest,
} from "./request";
import type { HelperSystem } from "./system";

/**
 * The root helper (`aethera-runner helper %i`): started by systemd as root
 * for one connection to its socket (root:aethera-runner 0660), with that
 * connection as its stdin and stdout. It checks who connected (peer.ts),
 * reads one request line, carries it out, answers one JSON line, and ends.
 *
 * It trusts nothing it is sent: the request is checked field by field, the
 * port rules are checked here against the config root wrote, and only the
 * ports in its own book are ever closed. Its stdout carries the answer
 * alone; its log goes to stderr (the journal).
 *
 * An `update` restarts the runner that asked for it, so its answer goes out
 * first and the rest of the work after (update.ts). An `updateCloudnet` is
 * carried out by a unit of its own, which this only starts.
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
  if (r.verb === "update" || r.verb === "updateCloudnet") return `${r.verb} ${r.version}`;
  if (r.verb === "wireguard") return `${r.verb} ${r.address} with ${r.peers.length} peer(s)`;
  if (r.verb === "wireguardKeep") return `${r.verb}: no peer but ${r.peers.length} named one(s)`;
  if (r.verb === "clusterConfig") return `${r.verb} ${r.self} with ${r.nodes.length} other node(s)`;
  return r.verb === "openPort" || r.verb === "closePort" ? `${r.verb} ${r.port}/${r.proto}` : r.verb;
}

/** What a request came to: its answer, and the work left once that is out. */
interface Done {
  answer: HelperAnswer;
  finish?: () => Promise<void>;
}

export async function runHelper(o: {
  input: Readable;
  output: Writable;
  /** Why the connection's peer is not served (peer.ts), or null: asked before a byte is read. */
  admit: () => Promise<string | null>;
  /** The CloudNet config root wrote (its reserved ports). */
  config: () => Promise<CloudnetConfig>;
  /** The file of the helper's book of the ports it opened (ports.ts). */
  book: string;
  /** For tests: how long a change waits for the book's lock. */
  lockWaitMs?: number;
  system: HelperSystem;
  /** Replaces the runner with the build in its update folder (update.ts, runUpdate); without it, `update` is refused. */
  update?: (version: string) => Promise<{ answer: HelperAnswer & { ok: true }; finish: () => Promise<void> }>;
  /** Takes an update of CloudNet in and starts its unit (cloudnet-work.ts); without it, `updateCloudnet` is refused. */
  updateCloudnet?: (r: { id: string; version: string }) => Promise<void>;
  /** Whether an update of CloudNet is at work: neither CloudNet nor the runner is touched meanwhile. */
  cloudnetUpdating?: () => Promise<boolean>;
  /** What it does for a network over several machines (cluster.ts); without it, its verbs are refused. */
  cluster?: Pick<ClusterKeeper, "status" | "wireguard" | "keep" | "config" | "stop">;
  /** Told the request once it is read: how long the helper may run depends on it. */
  onRequest?: (r: HelperRequest) => void;
  log: (line: string) => void;
}): Promise<void> {
  // The runner may hang up at any time (its own timeout ran out): that ends
  // nothing the helper began, and its answer then goes nowhere.
  const hungUp = () => {};
  o.input.on("error", hungUp);
  o.output.on("error", hungUp);
  let request: HelperRequest | null = null;
  let done: Done;
  let refusal: string | null;
  try {
    refusal = await o.admit();
  } catch (err) {
    refusal = `The helper's peer could not be checked: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (refusal !== null) {
    // Not read: whatever the peer sent stays unread.
    done = { answer: { ok: false, code: "REFUSED", message: refusal.slice(0, ANSWER_MESSAGE_MAX) } };
  } else {
    try {
      request = parseHelperRequest(await readLine(o.input, HELPER_LINE_MAX, HELPER_READ_TIMEOUT_MS));
      o.onRequest?.(request);
      done = await carryOut(request, o);
    } catch (err) {
      done = { answer: failure(err) };
    }
  }
  const { answer, finish } = done;
  o.log(`${describe(request)}: ${answer.ok ? "done" : `${answer.code}: ${answer.message}`}`);
  await new Promise<void>((resolve) => {
    o.output.once("error", () => resolve());
    o.output.end(`${JSON.stringify(answer)}\n`, () => resolve());
  });
  await finish?.();
}

async function notWhileCloudnetUpdates(o: Pick<Parameters<typeof runHelper>[0], "cloudnetUpdating">): Promise<void> {
  if (await o.cloudnetUpdating?.()) {
    throw new HostError("UPDATE_REFUSED", "CloudNet is being updated on this node: wait until that is done");
  }
}

async function carryOut(
  r: HelperRequest,
  o: Pick<Parameters<typeof runHelper>[0], "config" | "book" | "lockWaitMs" | "system" | "update" | "updateCloudnet" | "cloudnetUpdating" | "cluster">,
): Promise<Done> {
  const cluster = () => {
    if (!o.cluster) throw new Error("This helper sets up no cluster");
    return o.cluster;
  };
  switch (r.verb) {
    case "restart":
      await notWhileCloudnetUpdates(o);
      await o.system.restartCloudnet();
      return { answer: { ok: true, state: "restarting" } };
    case "ports": {
      const [c, book] = await Promise.all([o.config(), PortBook.load(o.book)]);
      return { answer: { ok: true, ports: portList(c, book.opened) } };
    }
    case "openPort":
    case "closePort": {
      const c = await o.config();
      const spec = { port: r.port, proto: r.proto };
      const ports = await PortBook.change(
        o.book,
        (book) => (r.verb === "openPort" ? book.open(spec, c, o.system) : book.close(spec, c, o.system)),
        { waitMs: o.lockWaitMs },
      );
      return { answer: { ok: true, ports } };
    }
    case "update":
      if (!o.update) throw new Error("This helper updates no runner");
      // That update is carried out by the program this one would replace.
      await notWhileCloudnetUpdates(o);
      return o.update(r.version);
    case "updateCloudnet":
      if (!o.updateCloudnet) throw new Error("This helper updates no CloudNet");
      await o.updateCloudnet({ id: r.id, version: r.version });
      return { answer: { ok: true, state: "updating" } };
    case "cluster":
      return { answer: { ok: true, cluster: await cluster().status() } };
    case "wireguard": {
      const spec = { address: r.address, range: r.range, peers: r.peers };
      return { answer: { ok: true, cluster: await cluster().wireguard(spec, await o.config()) } };
    }
    case "wireguardKeep":
      return { answer: { ok: true, cluster: await cluster().keep(r.peers) } };
    case "wireguardOff":
      return { answer: { ok: true, cluster: await cluster().wireguard(null, await o.config()) } };
    // The next three stop or restart CloudNet, under the update that is swapping it.
    case "clusterConfig": {
      await notWhileCloudnetUpdates(o);
      const spec = { clusterId: r.clusterId, self: r.self, nodes: r.nodes, restart: r.restart };
      return { answer: { ok: true, state: await cluster().config(spec) } };
    }
    case "clusterLocal":
      await notWhileCloudnetUpdates(o);
      return { answer: { ok: true, state: await cluster().config(null) } };
    case "stopCloudnet":
      await notWhileCloudnetUpdates(o);
      await cluster().stop();
      return { answer: { ok: true, state: "stopping" } };
  }
}
