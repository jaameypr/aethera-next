// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { uploadToServer } from "@/lib/utils/server-upload";
import { UploadError } from "@/lib/utils/upload-chunked";
import { jobPolling } from "@/components/backups/follow-job";

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
}

let pieces: Sent[] = [];
let calls: { url: string; init?: RequestInit }[] = [];
let jobs: Record<string, unknown>[] = [];
let finishAnswer: { status: number; body: unknown } = { status: 202, body: { jobId: "j1" } };
let holdPieces = false;
const everyMs = jobPolling.everyMs;

class FakeXhr {
  timeout = 0;
  status = 0;
  responseText = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  upload = { addEventListener: () => {} };
  private rec: Sent = { method: "", url: "", headers: {} };
  open(method: string, url: string) {
    this.rec.method = method;
    this.rec.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.rec.headers[k] = v;
  }
  abort() {
    this.onabort?.();
  }
  send(blob: Blob) {
    pieces.push(this.rec);
    if (holdPieces) return;
    queueMicrotask(() => {
      this.status = 200;
      this.responseText = JSON.stringify({ size: Number(this.rec.headers["X-Upload-Offset"]) + blob.size });
      this.onload?.();
    });
  }
}

beforeEach(() => {
  pieces = [];
  calls = [];
  holdPieces = false;
  finishAnswer = { status: 202, body: { jobId: "j1" } };
  jobs = [{ status: "done", result: { path: "a.txt" } }];
  jobPolling.everyMs = 0;
  (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (String(url).startsWith("/api/jobs/")) return Response.json(jobs.length > 1 ? jobs.shift() : jobs[0]);
      if (init?.method === "POST") return Response.json(finishAnswer.body, { status: finishAnswer.status });
      return new Response(null, { status: 204 });
    }),
  );
});

afterEach(() => {
  jobPolling.everyMs = everyMs;
  delete (globalThis as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  vi.unstubAllGlobals();
});

const file = new Blob(["hello"]);
const finishes = () => calls.filter((c) => c.init?.method === "POST");

describe("uploadToServer", () => {
  it("sends the pieces, finishes with the body and returns the done job", async () => {
    const job = await uploadToServer("s1", file, "file", { path: "a.txt" }, { waitMs: () => 0 });
    expect(job).toMatchObject({ status: "done", result: { path: "a.txt" } });
    expect(pieces).toHaveLength(1);
    const id = pieces[0].headers["X-Upload-Id"];
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(pieces[0]).toMatchObject({ method: "PUT", url: `/api/servers/s1/uploads/${id}` });
    expect(pieces[0].headers["X-Upload-Purpose"]).toBe("file");
    expect(calls[0].url).toBe(`/api/servers/s1/uploads/${id}/finish`);
    expect(calls[0].init).toMatchObject({ method: "POST", body: JSON.stringify({ path: "a.txt" }) });
    expect(calls[1].url).toBe("/api/jobs/j1");
  });

  it("finishes again when the job ends in a retryable error", async () => {
    jobs = [{ status: "error", error: "busy", result: { canRetry: true } }, { status: "done", result: {} }];
    const job = await uploadToServer("s1", file, "file", { path: "a.txt" }, { waitMs: () => 0 });
    expect(job.status).toBe("done");
    expect(finishes()).toHaveLength(2);
  });

  it("gives up with the job's text after 5 finishes", async () => {
    jobs = [{ status: "error", error: "still busy", result: { canRetry: true } }];
    const err = await uploadToServer("s1", file, "file", {}, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err).toMatchObject({ kind: "refused", message: "still busy" });
    expect(finishes()).toHaveLength(5);
  });

  it("throws a final job error at once", async () => {
    jobs = [{ status: "error", error: "disk full", result: { canRetry: false } }];
    const err = await uploadToServer("s1", file, "file", {}, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toMatchObject({ kind: "refused", message: "disk full" });
    expect(finishes()).toHaveLength(1);
  });

  it("sends a DELETE and throws cancelled when the signal aborts", async () => {
    holdPieces = true;
    const ctl = new AbortController();
    const p = uploadToServer("s1", file, "file", {}, { signal: ctl.signal }).catch((e) => e);
    await vi.waitFor(() => expect(pieces).toHaveLength(1));
    ctl.abort();
    const err = await p;
    expect(err).toMatchObject({ kind: "cancelled" });
    const del = calls.find((c) => c.init?.method === "DELETE");
    expect(del?.url).toBe(`/api/servers/s1/uploads/${pieces[0].headers["X-Upload-Id"]}`);
  });

  it("sends a keepalive DELETE on pagehide while under way, and not after the end", async () => {
    holdPieces = true;
    const ctl = new AbortController();
    const p = uploadToServer("s1", file, "file", {}, { signal: ctl.signal }).catch((e) => e);
    await vi.waitFor(() => expect(pieces).toHaveLength(1));
    calls = [];
    window.dispatchEvent(new Event("pagehide"));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`/api/servers/s1/uploads/${pieces[0].headers["X-Upload-Id"]}`);
    expect(calls[0].init).toMatchObject({ method: "DELETE", keepalive: true });
    // Let this upload end, so that its listener is gone.
    ctl.abort();
    await p;

    holdPieces = false;
    await uploadToServer("s1", file, "file", {}, { waitMs: () => 0 });
    calls = [];
    window.dispatchEvent(new Event("pagehide"));
    expect(calls).toHaveLength(0);
  });

  it("stops following a job without a DELETE and polls no more when the signal aborts", async () => {
    vi.useFakeTimers();
    jobPolling.everyMs = 1000;
    jobs = [{ status: "running" }];
    const ctl = new AbortController();
    const accepted = vi.fn();
    const p = uploadToServer("s1", file, "file", {}, { signal: ctl.signal, onJobAccepted: accepted }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(2500);
    expect(accepted).toHaveBeenCalledTimes(1);
    ctl.abort();
    expect(await p).toMatchObject({ kind: "cancelled" });
    const polls = calls.filter((c) => c.url.startsWith("/api/jobs/")).length;
    expect(polls).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.filter((c) => c.url.startsWith("/api/jobs/"))).toHaveLength(polls);
    expect(calls.some((c) => c.init?.method === "DELETE")).toBe(false);
    vi.useRealTimers();
  });

  it("finishes again after a network error on the finish request", async () => {
    let first = true;
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/finish") && first) {
        first = false;
        calls.push({ url, init });
        throw new TypeError("Failed to fetch");
      }
      return real(url, init);
    }));
    const job = await uploadToServer("s1", file, "file", {}, { waitMs: () => 0 });
    expect(job.status).toBe("done");
    expect(calls.filter((c) => c.url.endsWith("/finish"))).toHaveLength(2);
  });

  it("gives up with an UploadError when the finish answers 503 five times", async () => {
    finishAnswer = { status: 503, body: {} };
    const err = await uploadToServer("s1", file, "file", {}, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err.kind).toBe("gaveUp");
    expect(finishes()).toHaveLength(5);
  });

  it("wraps a finish request that never gets through into an UploadError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    const err = await uploadToServer("s1", file, "file", {}, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
  });

  it("refuses at once with the panel's text when the finish answers 404", async () => {
    finishAnswer = { status: 404, body: { error: "No such upload" } };
    const err = await uploadToServer("s1", file, "file", {}, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toMatchObject({ kind: "refused", message: "No such upload", status: 404 });
    expect(finishes()).toHaveLength(1);
  });

  it("can still be cancelled, with a DELETE, while it waits between finishes", async () => {
    jobs = [{ status: "error", error: "busy", result: { canRetry: true } }];
    const ctl = new AbortController();
    const p = uploadToServer("s1", file, "file", {}, { signal: ctl.signal, waitMs: () => 60_000 }).catch((e) => e);
    await vi.waitFor(() => expect(calls.some((c) => c.url === "/api/jobs/j1")).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    ctl.abort();
    expect(await p).toMatchObject({ kind: "cancelled" });
    expect(calls.some((c) => c.init?.method === "DELETE")).toBe(true);
  });
});
