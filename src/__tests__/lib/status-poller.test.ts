import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createStatusPoller,
  type ServerStatus,
  type StatusSnapshot,
} from "@/lib/servers/status-poller";

/** A status request the test answers when it chooses to. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(initial: ServerStatus) {
  const shown: ServerStatus[] = [];
  const settled: { status: ServerStatus; previous: ServerStatus }[] = [];
  const fetchStatus = vi.fn<() => Promise<StatusSnapshot | null>>();

  const poller = createStatusPoller({
    initial: { status: initial },
    fetchStatus,
    onChange: (s) => shown.push(s.status),
    onSettled: (s, previous) => settled.push({ status: s.status, previous }),
    fastMs: 2_000,
    slowMs: 5_000,
  });

  return { poller, shown, settled, fetchStatus, last: () => shown[shown.length - 1] };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("pressing stop", () => {
  it("shows stopping at once", () => {
    const { poller, last } = setup("running");

    poller.begin("stopping");

    expect(last()).toBe("stopping");
  });

  it("does not snap back to running when a status answer overtakes the stop request", async () => {
    const { poller, fetchStatus, last } = setup("running");
    poller.start();

    // A routine poll is on its way when the user presses stop...
    const early = deferred<StatusSnapshot | null>();
    fetchStatus.mockReturnValueOnce(early.promise);
    const earlyPoll = poller.poll();

    const answered = poller.begin("stopping");

    // ...and is answered from before the panel saw the stop.
    early.resolve({ status: "running" });
    await earlyPoll;
    expect(last()).toBe("stopping");

    // While the stop request is in flight, nothing is asked.
    await poller.poll();
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    fetchStatus.mockResolvedValue({ status: "stopping" });
    answered(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toBe("stopping");

    fetchStatus.mockResolvedValue({ status: "stopped" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(last()).toBe("stopped");

    poller.stop();
  });

  it("goes back to the real status when the panel refuses the request", async () => {
    const { poller, fetchStatus, last } = setup("running");
    fetchStatus.mockResolvedValue({ status: "running" });

    const answered = poller.begin("stopping");
    answered(false);
    await vi.advanceTimersByTimeAsync(0);

    expect(last()).toBe("running");
  });

  it("reports the outcome once, when the server has actually stopped", async () => {
    const { poller, fetchStatus, settled } = setup("running");
    poller.start();

    const answered = poller.begin("stopping");
    fetchStatus.mockResolvedValue({ status: "stopping" });
    answered(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual([]);

    fetchStatus.mockResolvedValue({ status: "stopped" });
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(settled).toEqual([{ status: "stopped", previous: "stopping" }]);
    poller.stop();
  });

  it("reports a stop that finished before the first answer", async () => {
    const { poller, fetchStatus, settled } = setup("running");

    const answered = poller.begin("stopping");
    fetchStatus.mockResolvedValue({ status: "stopped" });
    answered(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(settled).toEqual([{ status: "stopped", previous: "running" }]);
  });
});

describe("a restart", () => {
  it("is followed through stopping and starting to running", async () => {
    const { poller, fetchStatus, shown, settled } = setup("running");
    poller.start();

    const answered = poller.begin("stopping");
    fetchStatus.mockResolvedValue({ status: "stopping" });
    answered(true);
    await vi.advanceTimersByTimeAsync(0);

    fetchStatus.mockResolvedValue({ status: "starting" });
    await vi.advanceTimersByTimeAsync(2_000);
    fetchStatus.mockResolvedValue({ status: "running" });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(shown).toEqual(["stopping", "stopping", "starting", "running"]);
    expect(settled).toEqual([{ status: "running", previous: "starting" }]);
    poller.stop();
  });
});

describe("without the user doing anything", () => {
  it("notices a server that crashed, and reports it", async () => {
    const { poller, fetchStatus, last, settled } = setup("running");
    fetchStatus.mockResolvedValue({ status: "running" });
    poller.start();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()).toBe("running");

    fetchStatus.mockResolvedValue({
      status: "error",
      containerStatus: "crashed (exit 1), 3 times in a row — stopped",
    });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(last()).toBe("error");
    expect(settled).toEqual([{ status: "error", previous: "running" }]);
    poller.stop();
  });

  it("polls slowly when nothing is going on and quickly during a start or stop", async () => {
    const { poller, fetchStatus } = setup("stopped");
    fetchStatus.mockResolvedValue({ status: "stopped" });
    poller.start();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchStatus).toHaveBeenCalledTimes(2);

    fetchStatus.mockResolvedValue({ status: "starting" });
    const answered = poller.begin("starting");
    answered(true);
    await vi.advanceTimersByTimeAsync(0);
    fetchStatus.mockClear();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchStatus).toHaveBeenCalledTimes(5);
    poller.stop();
  });

  it("keeps the last known status when a poll fails", async () => {
    const { poller, fetchStatus, last } = setup("running");
    fetchStatus.mockResolvedValueOnce({ status: "running" });
    fetchStatus.mockRejectedValueOnce(new Error("network"));
    fetchStatus.mockResolvedValueOnce(null);
    poller.start();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(last()).toBe("running");
    expect(fetchStatus).toHaveBeenCalledTimes(3);
    poller.stop();
  });

  it("does not poll while the page is in the background", async () => {
    let active = false;
    const fetchStatus = vi.fn().mockResolvedValue({ status: "running" });
    const poller = createStatusPoller({
      initial: { status: "running" },
      fetchStatus,
      onChange: () => {},
      isActive: () => active,
    });
    poller.start();

    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchStatus).not.toHaveBeenCalled();

    active = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    poller.stop();
  });
});
