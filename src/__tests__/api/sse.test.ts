import { describe, it, expect, vi, afterEach } from "vitest";
import { sseResponse, type SseChannel } from "@/lib/api/sse";

/** Reads everything the response has produced so far, without waiting for more. */
async function readAvailable(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const next = await Promise.race([
      reader.read(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 20)),
    ]);
    if (!next || next.done) break;
    text += decoder.decode(next.value);
  }
  reader.releaseLock();
  return text;
}

/** Opens a stream and hands back its channel once setup has run. */
async function open(signal: AbortSignal) {
  let channel!: SseChannel;
  const response = sseResponse(signal, (c) => {
    channel = c;
  });
  await Promise.resolve();
  await Promise.resolve();
  return { response, channel };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("sseResponse", () => {
  it("answers as an event stream that proxies must not buffer or transform", async () => {
    const { response, channel } = await open(new AbortController().signal);

    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    channel.close();
  });

  it("sends named and default events", async () => {
    const { response, channel } = await open(new AbortController().signal);

    channel.send("history", [1, 2]);
    channel.send(null, { cpu: 5 });

    const text = await readAvailable(response);
    expect(text).toContain('event: history\ndata: [1,2]\n\n');
    expect(text).toContain('\ndata: {"cpu":5}\n\n');
    channel.close();
  });

  it("runs cleanup once when the client leaves", async () => {
    const abort = new AbortController();
    const { channel } = await open(abort.signal);
    const cleanup = vi.fn();
    channel.onClose(cleanup);

    abort.abort();
    channel.close();

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(channel.closed).toBe(true);
  });

  it("runs cleanup at once when it is registered after the client already left", async () => {
    // A client that disconnects while Docker is still being asked for the
    // stream used to leave that stream running forever.
    const abort = new AbortController();
    const { channel } = await open(abort.signal);

    abort.abort();
    const stopDockerStream = vi.fn();
    channel.onClose(stopDockerStream);

    expect(stopDockerStream).toHaveBeenCalledTimes(1);
  });

  it("does not run setup's stream for a request that was already aborted", async () => {
    const abort = new AbortController();
    abort.abort();

    const { channel } = await open(abort.signal);

    // Setup never ran: the channel was closed before it could.
    expect(channel).toBeUndefined();
  });

  it("ignores writes and a second close after it has ended", async () => {
    const { response, channel } = await open(new AbortController().signal);

    channel.close();
    channel.send(null, { late: true });
    channel.close();

    expect(await readAvailable(response)).not.toContain("late");
  });

  it("keeps a quiet connection alive with comment lines", async () => {
    vi.useFakeTimers();
    let channel!: SseChannel;
    const response = sseResponse(new AbortController().signal, (c) => {
      channel = c;
    });
    await vi.advanceTimersByTimeAsync(31_000);
    vi.useRealTimers();

    const text = await readAvailable(response);
    expect(text.match(/: ping/g)).toHaveLength(2);
    channel.close();
  });

  it("ends the stream with a reason when setup fails", async () => {
    const response = sseResponse(new AbortController().signal, async () => {
      throw new Error("docker unreachable");
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(await readAvailable(response)).toContain(
      'event: end\ndata: {"reason":"docker unreachable"}',
    );
  });
});
