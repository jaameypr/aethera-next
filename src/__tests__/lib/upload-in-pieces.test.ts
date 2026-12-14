import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sendInPieces, uploadChunked, UploadError, uploadErrorText } from "@/lib/utils/upload-chunked";

const MiB = 1024 * 1024;

type Answer = { status: number; body?: unknown } | "network" | "timeout";

interface Sent {
  method: string;
  url: string;
  offset: number;
  length: number;
  headers: Record<string, string>;
}

let sent: Sent[] = [];
let script: Answer[] = [];
let fallback: Answer = { status: 200 };
let size = 0;
let beforeNetworkError: (() => void) | null = null;

class FakeXhr {
  timeout = 0;
  status = 0;
  responseText = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  upload = { addEventListener: () => {} };
  private finished = false;
  private method = "";
  private url = "";
  private headers: Record<string, string> = {};

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v;
  }
  abort() {
    if (this.finished) return;
    this.onabort?.();
  }
  send(blob: Blob) {
    const offset = Number(this.headers["X-Upload-Offset"]);
    sent.push({
      method: this.method,
      url: this.url,
      offset,
      length: blob.size,
      headers: this.headers,
    });
    const answer = script.shift() ?? fallback;
    queueMicrotask(() => {
      if (answer === "network") {
        this.finished = true;
        beforeNetworkError?.();
        return this.onerror?.();
      }
      if (answer === "timeout") return this.ontimeout?.();
      this.status = answer.status;
      let body = answer.body;
      if (body === undefined && answer.status === 200) {
        size = offset + blob.size;
        body = { size };
      }
      this.responseText = JSON.stringify(body ?? {});
      this.onload?.();
    });
  }
}

const target = { url: "/up", method: "POST" as const, uploadId: "11111111-1111-4111-8111-111111111111" };
const file = (bytes: number) => new Blob([new Uint8Array(bytes)]);

beforeEach(() => {
  sent = [];
  script = [];
  fallback = { status: 200 };
  size = 0;
  beforeNetworkError = null;
  (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
});

afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest;
});

describe("sendInPieces", () => {
  it("sends a 12 MiB file as three pieces at offsets 0, 5 MiB, 10 MiB", async () => {
    await sendInPieces(file(12 * MiB), { ...target, headers: { "X-Upload-Purpose": "x" } }, { waitMs: () => 0 });
    expect(sent.map((s) => [s.method, s.url, s.offset, s.length])).toEqual([
      ["POST", "/up", 0, 5 * MiB],
      ["POST", "/up", 5 * MiB, 5 * MiB],
      ["POST", "/up", 10 * MiB, 2 * MiB],
    ]);
    expect(sent[1].headers).toMatchObject({
      "X-Upload-Id": target.uploadId,
      "X-Upload-Offset": String(5 * MiB),
      "X-Upload-Size": String(12 * MiB),
      "Content-Type": "application/octet-stream",
      "X-Upload-Purpose": "x",
    });
  });

  it("sends a dropped piece again and goes on from the size the panel says", async () => {
    script = [
      { status: 200 },
      "network",
      { status: 409, body: { error: "offset", code: "UPLOAD_OFFSET", size: 10 * MiB } },
      { status: 200 },
    ];
    await sendInPieces(file(12 * MiB), target, { waitMs: () => 0 });
    expect(sent.map((s) => s.offset)).toEqual([0, 5 * MiB, 5 * MiB, 10 * MiB]);
  });

  it("waits 1 s, 2 s, 4 s ... at most 30 s between tries", async () => {
    vi.useFakeTimers();
    script = Array(7).fill({ status: 503 });
    const p = sendInPieces(file(10), target);
    const done = p.catch(() => {});
    const waits = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
    for (const w of waits) {
      await vi.advanceTimersByTimeAsync(w - 1);
      const before = sent.length;
      await vi.advanceTimersByTimeAsync(1);
      expect(sent.length).toBe(before + 1);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
  });

  it("gives up after 10 tries in a row without progress", async () => {
    fallback = { status: 503 };
    const err = await sendInPieces(file(10), target, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err.kind).toBe("gaveUp");
    expect(sent).toHaveLength(10);
  });

  it("gives up with the status of the last answer, so a proxy's 502 is said in the page's words", async () => {
    fallback = { status: 502 };
    const err = await sendInPieces(file(10), target, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toMatchObject({ kind: "gaveUp", status: 502 });
    expect(uploadErrorText(err, (key) => `T:${key}`, "fb")).toBe("T:uploads.proxyBadGateway");
  });

  it("gives up without a status when the last try got no answer", async () => {
    script = [...Array(9).fill({ status: 504 }), "network"];
    const err = await sendInPieces(file(10), target, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toMatchObject({ kind: "gaveUp" });
    expect(err.status).toBeUndefined();
    expect(sent).toHaveLength(10);
  });

  it("stops at once when cancelled during a wait", async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    script = [{ status: 503 }];
    const result = sendInPieces(file(10), target, { signal: ctrl.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(1);
    ctrl.abort();
    const err = await result;
    expect(err).toBeInstanceOf(UploadError);
    expect(err.kind).toBe("cancelled");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
  });

  it("does not start a wait for an upload already cancelled", async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    script = ["network"];
    beforeNetworkError = () => ctrl.abort();
    const err = await sendInPieces(file(10), target, { signal: ctrl.signal }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err.kind).toBe("cancelled");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
  });

  it("retries after a timeout", async () => {
    script = ["timeout", { status: 200 }];
    await sendInPieces(file(10), target, { waitMs: () => 0 });
    expect(sent).toHaveLength(2);
  });

  it("says the panel's reason for a refused piece", async () => {
    script = [{ status: 413, body: { error: "An upload may be at most 1 GiB" } }];
    const err = await sendInPieces(file(10), target, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err.kind).toBe("refused");
    expect(err.status).toBe(413);
    expect(err.message).toBe("An upload may be at most 1 GiB");
    expect(sent).toHaveLength(1);
  });

  it("says the panel's code for a refused piece", async () => {
    script = [{ status: 429, body: { error: "You have 3 uploads open already", code: "UPLOADS_OPEN" } }];
    const err = await sendInPieces(file(10), target, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toMatchObject({ kind: "refused", status: 429, code: "UPLOADS_OPEN" });
    expect(sent).toHaveLength(1);
  });

  it("says the limit the panel names with a refusal, and only a whole number of bytes", async () => {
    const limit = 20 * 1024 * MiB;
    script = [{ status: 413, body: { error: "A file may be at most 20 GiB", code: "TOO_LARGE", limit } }];
    const err = await sendInPieces(file(10), target, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toMatchObject({ kind: "refused", status: 413, code: "TOO_LARGE", limit, fromPanel: true });

    for (const odd of ["20", -1, 1.5, Number.MAX_SAFE_INTEGER + 2, null]) {
      script = [{ status: 413, body: { error: "Too large", code: "TOO_LARGE", limit: odd } }];
      const refused = await sendInPieces(file(10), target, { waitMs: () => 0 }).catch((e) => e);
      expect(refused.limit).toBeUndefined();
    }
  });

  it("tells a refusal that is not the panel's (a proxy's error page) apart", async () => {
    script = [{ status: 413, body: "<html><body>413 Request Entity Too Large</body></html>" }];
    const err = await sendInPieces(file(10), target, { waitMs: () => 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err).toMatchObject({ kind: "refused", status: 413, message: "Upload refused (413)", fromPanel: false });
    expect(err.code).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("stops when cancelled and sends nothing more", async () => {
    const ctrl = new AbortController();
    script = [{ status: 200 }];
    const p = sendInPieces(file(12 * MiB), target, {
      waitMs: () => 0,
      signal: ctrl.signal,
      onProgress: (pr) => {
        if (pr.loaded >= 5 * MiB) ctrl.abort();
      },
    });
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect(err.kind).toBe("cancelled");
    expect(sent).toHaveLength(1);
  });

  it("does not send when already cancelled", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const err = await sendInPieces(file(10), target, { signal: ctrl.signal }).catch((e) => e);
    expect(err.kind).toBe("cancelled");
    expect(sent).toHaveLength(0);
  });

  it("sends an empty file as one empty piece", async () => {
    await sendInPieces(file(0), target, { waitMs: () => 0 });
    expect(sent.map((s) => [s.offset, s.length])).toEqual([[0, 0]]);
  });
});

describe("uploadChunked", () => {
  let requests: Array<{ url: string; method: string; headers: Record<string, string> }>;
  let finishStatus: number;

  beforeEach(() => {
    requests = [];
    finishStatus = 202;
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        requests.push({ url, method: init.method ?? "GET", headers: (init.headers ?? {}) as Record<string, string> });
        return new Response(JSON.stringify({ jobId: "j" }), { status: url === "/finish" ? finishStatus : 204 });
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const named = (bytes: number) => new File([new Uint8Array(bytes)], "b.tar.gz");

  it("lets go of what the panel staged when a piece is refused", async () => {
    script = [{ status: 413, body: { error: "x", code: "IMPORT_LIMIT" } }];

    await expect(uploadChunked(named(10), "/up", "/finish", {}, () => {}, { cancelUrl: "/up" })).rejects.toMatchObject({
      code: "IMPORT_LIMIT",
    });

    expect(requests).toEqual([{ url: "/up", method: "DELETE", headers: { "X-Upload-Id": sent[0].headers["X-Upload-Id"] } }]);
  });

  it("lets go of it when the finish is refused, and not when it is taken", async () => {
    finishStatus = 400;
    await uploadChunked(named(10), "/up", "/finish", {}, () => {}, { cancelUrl: "/up" });
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(["POST /finish", "DELETE /up"]);

    requests = [];
    finishStatus = 202;
    await uploadChunked(named(10), "/up", "/finish", {}, () => {}, { cancelUrl: "/up" });
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(["POST /finish"]);
  });

  it("sends no cancel without a place for it", async () => {
    script = [{ status: 413, body: { error: "x" } }];
    await expect(uploadChunked(named(10), "/up", "/finish", {}, () => {})).rejects.toBeInstanceOf(UploadError);
    expect(requests).toEqual([]);
  });
});

describe("uploadErrorText", () => {
  const t = (k: string) => `T:${k}`;
  it("maps the kinds", () => {
    expect(uploadErrorText(new UploadError("gaveUp"), t, "fb")).toBe("T:uploads.gaveUp");
    expect(uploadErrorText(new UploadError("cancelled"), t, "fb")).toBe("T:uploads.cancelled");
    expect(uploadErrorText(new UploadError("refused", "Too big", 413), t, "fb")).toBe("Too big");
    expect(uploadErrorText(new Error("boom"), t, "fb")).toBe("fb");
  });

  it("says in the user's language that too many uploads are open", () => {
    const tooMany = new UploadError("refused", "You have 3 uploads open already", 429, "UPLOADS_OPEN");
    expect(uploadErrorText(tooMany, t, "fb")).toBe("T:uploads.tooMany");
    expect(uploadErrorText(new UploadError("refused", "Something else", 429), t, "fb")).toBe("Something else");
  });
});
