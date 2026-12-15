// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { discardUpload, finishAgain, finishWaitMs, uploadToServer } from "@/lib/utils/server-upload";
import { UploadError, uploadErrorText } from "@/lib/utils/upload-chunked";
import { jobPolling } from "@/components/backups/follow-job";
import { buildT, getTranslations } from "@/lib/i18n";

const t = buildT(getTranslations("en"));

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
/** Answers each held piece when called. */
let held: Array<() => void> = [];
/** What the panel answers to a piece: 200 takes it. */
let pieceStatus = 200;
/** What it says to the next pieces instead, in their order. */
let pieceAnswers: { status: number; body: unknown }[] = [];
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
    const answer = () =>
      queueMicrotask(() => {
        const said = pieceAnswers.shift();
        this.status = said?.status ?? pieceStatus;
        this.responseText = said
          ? JSON.stringify(said.body)
          : pieceStatus === 200 ? JSON.stringify({ size: Number(this.rec.headers["X-Upload-Offset"]) + blob.size }) : "{}";
        this.onload?.();
      });
    if (holdPieces) held.push(answer);
    else answer();
  }
}

beforeEach(() => {
  pieces = [];
  calls = [];
  holdPieces = false;
  held = [];
  pieceStatus = 200;
  pieceAnswers = [];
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
/** No waits: between tries after a failure, nor between finishes. */
const quick = { waitMs: () => 0, finishWaitMs: () => 0 };
const deletes = () => calls.filter((c) => c.init?.method === "DELETE");
const finishes = () => calls.filter((c) => c.init?.method === "POST");

describe("uploadToServer", () => {
  it("sends the pieces, finishes with the body and returns the done job", async () => {
    const job = await uploadToServer("s1", file, "file", { path: "a.txt" }, quick);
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

  it("tells the upload's id before its first piece goes", async () => {
    let told: string | undefined;
    await uploadToServer("s1", file, "world", {}, { ...quick, onStarted: (id) => (told = id) });
    expect(told).toBe(pieces[0].headers["X-Upload-Id"]);
  });

  it("finishes again when the job ends in a retryable error", async () => {
    jobs = [{ status: "error", error: "busy", result: { canRetry: true } }, { status: "done", result: {} }];
    const job = await uploadToServer("s1", file, "file", { path: "a.txt" }, quick);
    expect(job.status).toBe("done");
    expect(finishes()).toHaveLength(2);
  });

  it("gives up with the job's text after 5 finishes, and lets go of the staged file", async () => {
    jobs = [{ status: "error", error: "still busy", result: { canRetry: true } }];
    const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err).toMatchObject({ kind: "refused", message: "still busy" });
    expect(finishes()).toHaveLength(5);
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]).toMatchObject({
      url: `/api/servers/s1/uploads/${pieces[0].headers["X-Upload-Id"]}`,
      init: { method: "DELETE", keepalive: true },
    });
  });

  it("passes the job's code on when the finishes run out", async () => {
    jobs = [{ status: "error", error: "no room", result: { canRetry: true, code: "NO_ROOM" } }];
    const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    expect(err).toMatchObject({ kind: "refused", message: "no room", code: "NO_ROOM" });
  });

  it("passes the limit a job's refusal names on with its code", async () => {
    const limit = 20 * 1024 * 1024 * 1024;
    jobs = [
      {
        status: "error",
        error: "The zip unpacks to more than 20 GiB",
        result: { canRetry: false, code: "ZIP_TOO_LARGE", limit },
      },
    ];
    const err = await uploadToServer("s1", file, "world", {}, quick).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err).toMatchObject({ kind: "refused", code: "ZIP_TOO_LARGE", limit, fromPanel: true });
  });

  it("marks a job that failed without a text of the panel's, so the page says it in its own words", async () => {
    jobs = [{ status: "error", result: { canRetry: false } }];
    const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err).toMatchObject({ kind: "refused", fromPanel: false });
  });

  it("waits 5, 10, 20, 40 s between finishes, at most a minute", async () => {
    expect([0, 1, 2, 3, 4, 5].map(finishWaitMs)).toEqual([5000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    jobs = [{ status: "error", error: "still busy", result: { canRetry: true } }];
    const waits: number[] = [];
    await uploadToServer("s1", file, "file", {}, {
      waitMs: () => 0,
      finishWaitMs: (n) => {
        waits.push(n);
        return 0;
      },
    }).catch((e) => e);
    expect(waits).toEqual([0, 1, 2, 3]);
  });

  it("throws a final job error at once, and sends no DELETE: the panel removed the file", async () => {
    jobs = [{ status: "error", error: "disk full", result: { canRetry: false } }];
    const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    expect(err).toMatchObject({ kind: "refused", message: "disk full" });
    expect(finishes()).toHaveLength(1);
    expect(deletes()).toHaveLength(0);
  });

  describe("while the panel's disk is full", () => {
    const FULL = { status: 507, body: { error: "The disk has no room left for this", code: "DISK_FULL" } };
    const MiB = 1024 * 1024;
    const big = new Blob([new Uint8Array(6 * MiB)]);
    const pieceIds = () => pieces.map((p) => p.headers["X-Upload-Id"]);
    /** An upload that stops at a full disk; says its id. */
    async function stopped(goOn?: string) {
      pieceAnswers = goOn ? [FULL] : [{ status: 200, body: { size: 5 * MiB } }, FULL];
      let id = "";
      const err = await uploadToServer("s1", big, "file", {}, { ...quick, goOn, onStarted: (started) => (id = started) }).catch((e) => e);
      expect(err).toMatchObject({ kind: "refused", code: "DISK_FULL", kept: true });
      expect(uploadErrorText(err, t, "")).toBe("The disk is full. Free up some space and try again.");
      return id;
    }

    it("is refused at once, what arrived kept, and goes on from there when it is told to", async () => {
      const id = await stopped();
      expect(pieces).toHaveLength(2);
      expect(deletes()).toHaveLength(0);

      expect(await stopped(id)).toBe(id);
      expect(deletes()).toHaveLength(0);

      // A part of the piece that failed had been written: the panel says how much of it is there.
      pieceAnswers = [{ status: 409, body: { error: "offset", code: "UPLOAD_OFFSET", size: 5 * MiB + 3 } }];
      await uploadToServer("s1", big, "file", {}, { ...quick, goOn: id });
      expect(new Set(pieceIds())).toEqual(new Set([id]));
      expect(pieces.map((p) => Number(p.headers["X-Upload-Offset"]))).toEqual([0, 5 * MiB, 5 * MiB, 5 * MiB, 5 * MiB + 3]);
      expect(finishes()[0].url).toBe(`/api/servers/s1/uploads/${id}/finish`);
      expect(deletes()).toHaveLength(0);
    });

    it("lets go of it when the page is left, once, and then starts anew", async () => {
      const id = await stopped();
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new Event("pagehide"));
      expect(deletes().map((c) => c.url)).toEqual([`/api/servers/s1/uploads/${id}`]);
      await uploadToServer("s1", file, "file", {}, { ...quick, goOn: id });
      expect(pieceIds().at(-1)).not.toBe(id);
    });

    it("lets go of it when it is discarded, or refused for good on its next try", async () => {
      const id = await stopped();
      await discardUpload("s1", id);
      window.dispatchEvent(new Event("pagehide"));
      expect(deletes()).toHaveLength(1);

      const other = await stopped();
      pieceAnswers = [{ status: 400, body: { error: "No" } }];
      await uploadToServer("s1", file, "file", {}, { ...quick, goOn: other }).catch(() => {});
      window.dispatchEvent(new Event("pagehide"));
      expect(deletes().map((c) => c.url)).toEqual([`/api/servers/s1/uploads/${id}`, `/api/servers/s1/uploads/${other}`]);
    });
  });

  it("lets go of the staged file with one DELETE when the pieces cannot be sent", async () => {
    pieceStatus = 503;
    const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    // The last status goes with it: the page says a proxy's 503 in its own words.
    expect(err).toMatchObject({ kind: "gaveUp", status: 503 });
    expect(pieces).toHaveLength(10);
    expect(finishes()).toHaveLength(0);
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0].init).toMatchObject({ method: "DELETE", keepalive: true });
  });

  it("waits out a following that fails 8 times in a row, then finishes again into a new job", async () => {
    let started = 0;
    let asked = 0;
    const waits: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (String(url).endsWith("/finish")) return Response.json({ jobId: `j${++started}` }, { status: 202 });
      if (url === "/api/jobs/j1") {
        // The panel restarts: no answer, then 502s, then the job it reset.
        if (++asked <= 4) throw new TypeError("Failed to fetch");
        if (asked <= 8) return new Response(null, { status: 502 });
        return Response.json({ status: "error", error: "restarted", result: { canRetry: true } });
      }
      if (url === "/api/jobs/j2") return Response.json({ status: "done", result: { path: "a.txt" } });
      return new Response(null, { status: 204 });
    }));

    const job = await uploadToServer("s1", file, "file", { path: "a.txt" }, {
      waitMs: (n) => {
        waits.push(n);
        return 0;
      },
      finishWaitMs: () => 0,
    });

    expect(job).toMatchObject({ status: "done", result: { path: "a.txt" } });
    expect(finishes()).toHaveLength(2);
    expect(waits).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(deletes()).toHaveLength(0);
  });

  it("gives up following after 10 failed asks in a row", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (String(url).endsWith("/finish")) return Response.json({ jobId: "j1" }, { status: 202 });
      if (String(url).startsWith("/api/jobs/")) return new Response(null, { status: 504 });
      return new Response(null, { status: 204 });
    }));
    const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    expect(err).toMatchObject({ kind: "gaveUp", status: 504 });
    expect(calls.filter((c) => c.url === "/api/jobs/j1")).toHaveLength(10);
    expect(finishes()).toHaveLength(1);
    // Whether the hand-over still runs is not known: the panel refuses the DELETE while it does.
    expect(deletes()).toHaveLength(1);
  });

  it("stops following at once on a 401, 403 or 404, and says why in the page's words", async () => {
    for (const [status, code, key] of [
      [401, "FOLLOW_SIGNED_OUT", "jobFollow.signedOut"],
      [403, "FOLLOW_FORBIDDEN", "jobFollow.forbidden"],
      [404, "FOLLOW_NOT_FOUND", "jobFollow.notFound"],
    ] as const) {
      calls = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (String(url).endsWith("/finish")) return Response.json({ jobId: "j1" }, { status: 202 });
        // The panel's own answer carries its header.
        if (String(url).startsWith("/api/jobs/")) return Response.json({ error: "No" }, { status, headers: { "x-aethera-panel": "1" } });
        // The panel refuses to renew the session as well.
        if (url === "/api/auth/refresh") return Response.json({ error: "Invalid refresh token" }, { status: 401 });
        return new Response(null, { status: 204 });
      }));

      const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);

      expect(err).toBeInstanceOf(UploadError);
      expect(err).toMatchObject({ kind: "gaveUp", status, code });
      expect(calls.filter((c) => c.url === "/api/jobs/j1"), String(status)).toHaveLength(1);
      expect(uploadErrorText(err, t, "?")).toBe(t(key));
      expect(err.message).not.toMatch(/restore/i);
    }
  });

  it("waits out a 408 and a 429 while it follows, as a 5xx", async () => {
    let asked = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (String(url).endsWith("/finish")) return Response.json({ jobId: "j1" }, { status: 202 });
      if (url === "/api/jobs/j1") {
        asked++;
        if (asked === 1) return new Response(null, { status: 429 });
        if (asked === 2) return new Response(null, { status: 408 });
        return Response.json({ status: "done", result: { path: "a.txt" } });
      }
      return new Response(null, { status: 204 });
    }));

    expect(await uploadToServer("s1", file, "file", {}, quick)).toMatchObject({ status: "done" });
    expect(asked).toBe(3);
  });

  it("ends as failed, said as such, when the page comes back from the back/forward cache to an upload it dropped", async () => {
    let deleted = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (init?.method === "DELETE") deleted = true;
      // The panel has the upload no more once it took the DELETE.
      if (!init?.method) return deleted ? Response.json({ error: "No such upload" }, { status: 404 }) : Response.json({ size: 0 });
      return new Response(null, { status: 204 });
    }));
    holdPieces = true;
    const p = uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    await vi.waitFor(() => expect(pieces).toHaveLength(1));
    const base = `/api/servers/s1/uploads/${pieces[0].headers["X-Upload-Id"]}`;

    window.dispatchEvent(new Event("pagehide"));
    expect(deleted).toBe(true);
    const shown = new Event("pageshow");
    Object.defineProperty(shown, "persisted", { value: true });
    window.dispatchEvent(shown);

    const err = await p;
    expect(err).toBeInstanceOf(UploadError);
    expect(err).toMatchObject({ kind: "refused", code: "UPLOAD_DROPPED" });
    expect(uploadErrorText(err, t, "?")).toBe(t("uploads.dropped"));
    // It asked the panel, and sent no second DELETE.
    expect(calls.filter((c) => c.url === base && !c.init?.method)).toHaveLength(1);
    expect(deletes()).toHaveLength(1);
    expect(finishes()).toHaveLength(0);
  });

  it("goes on when the page comes back from the cache and the panel kept the upload, and not for a page shown anew", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (String(url).startsWith("/api/jobs/")) return Response.json({ status: "done", result: { path: "a.txt" } });
      if (init?.method === "POST") return Response.json({ jobId: "j1" }, { status: 202 });
      // The panel refused the DELETE (a hand-over of it had started), and still has it.
      if (init?.method === "DELETE") return Response.json({ error: "This upload is being finished" }, { status: 409 });
      return Response.json({ size: 0 });
    }));
    holdPieces = true;
    const p = uploadToServer("s1", file, "file", {}, quick);
    await vi.waitFor(() => expect(pieces).toHaveLength(1));

    window.dispatchEvent(new Event("pagehide"));
    // A page shown that was not in the cache changes nothing.
    window.dispatchEvent(new Event("pageshow"));
    const shown = new Event("pageshow");
    Object.defineProperty(shown, "persisted", { value: true });
    window.dispatchEvent(shown);
    await vi.waitFor(() => expect(calls.filter((c) => !c.init?.method && c.url.startsWith("/api/servers/"))).toHaveLength(1));
    for (const answer of held) answer();

    expect(await p).toMatchObject({ status: "done", result: { path: "a.txt" } });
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
    await uploadToServer("s1", file, "file", {}, quick);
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
    const job = await uploadToServer("s1", file, "file", {}, quick);
    expect(job.status).toBe("done");
    expect(calls.filter((c) => c.url.endsWith("/finish"))).toHaveLength(2);
  });

  it("waits out a finish that gets a 5xx 9 times in a row, with the pieces' waits", async () => {
    let posted = 0;
    const real = globalThis.fetch;
    const waits: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/finish") && ++posted <= 9) {
        calls.push({ url, init });
        return new Response(null, { status: 503 });
      }
      return real(url, init);
    }));
    const job = await uploadToServer("s1", file, "file", {}, {
      waitMs: (n) => {
        waits.push(n);
        return 0;
      },
      finishWaitMs: () => 0,
    });
    expect(job.status).toBe("done");
    expect(finishes()).toHaveLength(10);
    expect(waits).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("gives up with an UploadError when the finish answers 503 ten times, and lets go of the staged file", async () => {
    finishAnswer = { status: 503, body: {} };
    const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err.kind).toBe("gaveUp");
    expect(err.status).toBe(503);
    expect(finishes()).toHaveLength(10);
    expect(deletes()).toHaveLength(1);
  });

  it("wraps a finish request that never gets through into an UploadError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
  });

  it("refuses at once with the panel's text when the finish answers 404, and lets go of the staged file", async () => {
    finishAnswer = { status: 404, body: { error: "No such upload" } };
    const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    expect(err).toMatchObject({ kind: "refused", message: "No such upload", status: 404 });
    expect(finishes()).toHaveLength(1);
    expect(deletes()).toHaveLength(1);
  });

  it("says the panel's code when a finish is refused for too many open uploads", async () => {
    finishAnswer = { status: 429, body: { error: "You have 3 uploads open already", code: "UPLOADS_OPEN" } };
    const err = await uploadToServer("s1", file, "file", {}, quick).catch((e) => e);
    expect(err).toMatchObject({ kind: "refused", status: 429, code: "UPLOADS_OPEN" });
    expect(finishes()).toHaveLength(1);
  });

  it("can still be cancelled, with a DELETE, while it waits between finishes", async () => {
    jobs = [{ status: "error", error: "busy", result: { canRetry: true } }];
    const ctl = new AbortController();
    const p = uploadToServer("s1", file, "file", {}, { signal: ctl.signal, waitMs: () => 0, finishWaitMs: () => 60_000 }).catch(
      (e) => e,
    );
    await vi.waitFor(() => expect(calls.some((c) => c.url === "/api/jobs/j1")).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    ctl.abort();
    expect(await p).toMatchObject({ kind: "cancelled" });
    expect(deletes()).toHaveLength(1);
  });
});

describe("finishAgain", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

  it("finishes an upload the panel keeps, by its id, sends no piece and returns the done job", async () => {
    jobs = [{ status: "done", result: { restoreJobId: "r2" } }];
    const job = await finishAgain("s1", ID, {}, quick);
    expect(job).toMatchObject({ status: "done", result: { restoreJobId: "r2" } });
    expect(pieces).toHaveLength(0);
    expect(finishes()).toEqual([
      { url: `/api/servers/s1/uploads/${ID}/finish`, init: expect.objectContaining({ method: "POST", body: "{}" }) },
    ]);
  });

  it("says the panel keeps the upload once its finishes ran out; an upload that let go of it does not", async () => {
    jobs = [{ status: "error", error: "still busy", result: { canRetry: true, code: "HOST_UNREACHABLE" } }];
    const ranOut = await finishAgain("s1", ID, {}, quick).catch((e) => e);
    expect(ranOut).toMatchObject({ kind: "refused", code: "HOST_UNREACHABLE", kept: true });
    expect(finishes()).toHaveLength(5);
    calls = [];
    jobs = [{ status: "error", error: "The server already has a world", result: { canRetry: true, code: "SERVER_HAS_WORLD" } }];
    const kept = await finishAgain("s1", ID, {}, quick).catch((e) => e);
    expect(kept).toBeInstanceOf(UploadError);
    expect(kept).toMatchObject({ kind: "refused", code: "SERVER_HAS_WORLD", kept: true });
    expect(deletes()).toHaveLength(0);

    const dropped = await uploadToServer("s1", file, "world", {}, quick).catch((e) => e);
    expect(dropped).toMatchObject({ kind: "refused", code: "SERVER_HAS_WORLD", kept: false });
    expect(deletes()).toHaveLength(1);

    jobs = [{ status: "error", error: "The server already has a world", result: { canRetry: false, code: "SERVER_HAS_WORLD" } }];
    expect(await finishAgain("s1", ID, {}, quick).catch((e) => e)).toMatchObject({ kind: "refused", kept: false });
  });

  it("says at once, after one finish and no wait, a world the server has: only the user can clear it", async () => {
    jobs = [{ status: "error", error: "The server already has a world", result: { canRetry: true, code: "SERVER_HAS_WORLD" } }];
    // The waits as they are, watched.
    const waits = vi.fn(finishWaitMs);
    const started = Date.now();

    const err = await finishAgain("s1", ID, {}, { finishWaitMs: waits }).catch((e) => e);

    expect(err).toMatchObject({ kind: "refused", code: "SERVER_HAS_WORLD", kept: true });
    expect(finishes()).toHaveLength(1);
    expect(waits).not.toHaveBeenCalled();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(deletes()).toHaveLength(0);
  }, 10_000);

  it("throws the panel's refusal and leaves the upload to the panel: no DELETE", async () => {
    finishAnswer = { status: 404, body: { error: "No such upload" } };
    const refused = await finishAgain("s1", ID, {}, quick).catch((e) => e);
    expect(refused).toBeInstanceOf(UploadError);
    expect(refused).toMatchObject({ kind: "refused", message: "No such upload" });

    finishAnswer = { status: 202, body: { jobId: "j1" } };
    jobs = [{ status: "error", error: "The server already has a world", result: { canRetry: false } }];
    expect(await finishAgain("s1", ID, {}, quick).catch((e) => e)).toMatchObject({ kind: "refused" });
    expect(deletes()).toHaveLength(0);
  });
});
