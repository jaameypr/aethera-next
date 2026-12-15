import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { HostError } from "@/host/errors";
import type { ConsoleFeedEvent } from "@/lib/networks/console-feed";

// One feed of a node's log lines for everyone who watches it: asked for once
// a second, never twice at once, and only while someone watches.

const logLines = vi.hoisted(() => vi.fn<(nodeId: string) => Promise<string[]>>());
vi.mock("@/lib/networks/cloudnet-client", () => ({ cloudnetLogLines: logLines }));

const feed = await import("@/lib/networks/console-feed");

/** Watches a node, and keeps what it is told. */
function watch(nodeId = "n1") {
  const events: ConsoleFeedEvent[] = [];
  const stop = feed.subscribeConsole(nodeId, (e) => events.push(e));
  return { events, stop };
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  logLines.mockReset();
  feed.forgetConsoleFeeds();
});
afterEach(() => {
  feed.forgetConsoleFeeds();
  vi.useRealTimers();
});

describe("the feed of a node's console", () => {
  it("asks once for two who watch, and gives both the window", async () => {
    logLines.mockResolvedValue(["a", "b"]);
    const one = watch();
    const two = watch();
    await pass(0);
    expect(logLines).toHaveBeenCalledTimes(1);
    expect(logLines).toHaveBeenCalledWith("n1");
    for (const w of [one, two]) expect(w.events).toEqual([{ type: "snapshot", lines: ["a", "b"] }]);
    // Who comes later gets the window at once, without another question.
    const three = watch();
    expect(three.events).toEqual([{ type: "snapshot", lines: ["a", "b"] }]);
    expect(logLines).toHaveBeenCalledTimes(1);
  });

  it("gives what is new each second, and says when lines were missed", async () => {
    expect(feed.CONSOLE_POLL_MS).toBe(1000);
    logLines.mockResolvedValueOnce(["a", "b"]).mockResolvedValueOnce(["a", "b", "c"]).mockResolvedValueOnce(["x"]).mockResolvedValue(["x"]);
    const w = watch();
    await pass(0);
    await pass(1000);
    await pass(1000);
    await pass(3000);
    expect(w.events).toEqual([
      { type: "snapshot", lines: ["a", "b"] },
      { type: "lines", lines: ["c"], gap: false },
      { type: "lines", lines: ["x"], gap: true },
    ]);
  });

  it("tells plain text only", async () => {
    logLines.mockResolvedValueOnce(["\u001b[32mDone\u001b[0m\n"]).mockResolvedValue(["\u001b[32mDone\u001b[0m\n", "\u001b]0;t\u0007<b>x</b>\u0000"]);
    const w = watch();
    await pass(1000);
    expect(w.events).toEqual([
      { type: "snapshot", lines: ["Done"] },
      { type: "lines", lines: ["<b>x</b>"], gap: false },
    ]);
  });

  it("never asks twice at once", async () => {
    let finish!: (lines: string[]) => void;
    logLines.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve))).mockResolvedValue(["a"]);
    const w = watch();
    await pass(3000);
    expect(logLines).toHaveBeenCalledTimes(1);
    finish(["a"]);
    await pass(0);
    expect(w.events).toEqual([{ type: "snapshot", lines: ["a"] }]);
    await pass(1000);
    expect(logLines).toHaveBeenCalledTimes(2);
  });

  it("does not ask again beside a question that still hangs, however often the page is opened and closed", async () => {
    let finish!: (lines: string[]) => void;
    logLines.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve))).mockResolvedValue(["b"]);
    for (let i = 0; i < 20; i++) {
      const w = watch();
      await pass(10);
      w.stop();
    }
    const last = watch();
    expect(logLines).toHaveBeenCalledTimes(1);
    finish(["a"]);
    await pass(0);
    expect(last.events).toEqual([{ type: "snapshot", lines: ["a"] }]);
  });

  it("says once that the node cannot be reached, waits longer, and says when it can be again", async () => {
    expect(feed.CONSOLE_RETRY_MS).toBe(5000);
    logLines
      .mockResolvedValueOnce(["a"])
      .mockRejectedValueOnce(new HostError("HOST_UNREACHABLE", "secret address 10.0.0.1"))
      .mockRejectedValueOnce(new HostError("HOST_UNREACHABLE", "away"))
      .mockRejectedValueOnce(new HostError("CLOUDNET_UNREACHABLE", "stopped"))
      .mockResolvedValue(["a", "b"]);
    const w = watch();
    await pass(1000);
    expect(w.events.slice(1)).toEqual([{ type: "state", reachable: false, code: "HOST_UNREACHABLE" }]);
    await pass(1000);
    expect(logLines).toHaveBeenCalledTimes(2);
    await pass(4000);
    expect(logLines).toHaveBeenCalledTimes(3);
    expect(w.events).toHaveLength(2);
    // Who comes now gets what is known, and that it is out of reach.
    expect(watch().events).toEqual([
      { type: "snapshot", lines: ["a"] },
      { type: "state", reachable: false, code: "HOST_UNREACHABLE" },
    ]);
    await pass(10_000);
    expect(w.events.slice(2)).toEqual([
      { type: "state", reachable: false, code: "CLOUDNET_UNREACHABLE" },
      { type: "state", reachable: true },
      { type: "lines", lines: ["b"], gap: false },
    ]);
  });

  it("gives an error without a code of its own a plain one, and never its text", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    logLines.mockRejectedValue(new Error("mongodb://user:secret@db"));
    const w = watch();
    await pass(0);
    expect(w.events).toEqual([{ type: "state", reachable: false, code: "FAILED" }]);
    vi.restoreAllMocks();
  });

  it("stops when nobody watches any more, and starts anew", async () => {
    logLines.mockResolvedValue(["a"]);
    const one = watch();
    const two = watch();
    await pass(0);
    one.stop();
    one.stop();
    await pass(1000);
    expect(logLines).toHaveBeenCalledTimes(2);
    two.stop();
    await pass(10_000);
    expect(logLines).toHaveBeenCalledTimes(2);

    logLines.mockResolvedValue(["z"]);
    const three = watch();
    expect(three.events).toEqual([]);
    await pass(0);
    expect(three.events).toEqual([{ type: "snapshot", lines: ["z"] }]);
  });

  it("is one per node, and one who fails to listen does not hold up the others", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    logLines.mockImplementation(async (nodeId) => [nodeId]);
    feed.subscribeConsole("n1", () => {
      throw new Error("gone");
    });
    const one = watch("n1");
    const two = watch("n2");
    await pass(0);
    expect(one.events).toEqual([{ type: "snapshot", lines: ["n1"] }]);
    expect(two.events).toEqual([{ type: "snapshot", lines: ["n2"] }]);
    vi.restoreAllMocks();
  });
});
