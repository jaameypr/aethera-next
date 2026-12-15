// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor, fireEvent, act } from "@testing-library/react";

// Files chosen or dropped to upload go up a few at a time: on a node each
// takes one of a few transfer slots. One that fails says what the panel
// answered, not only its name.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), dismiss: vi.fn() } }));

import { toast } from "sonner";
import { jobPolling } from "@/components/backups/follow-job";
import { ServerFilesTab } from "@/components/servers/ServerFilesTab";

const REFUSAL = "The node has too many transfers at once; try again shortly";

interface Held {
  name: string;
  release: () => void;
}

// One piece of each file waits here until the test lets it through.
let held: Held[] = [];
let open = 0;
let most = 0;
let requests: { method: string; url: string; headers: Record<string, string>; body?: string }[] = [];
const names = new Map<string, string>();
const everyMs = jobPolling.everyMs;
let jobGate: Promise<void> | null = null;
/** While set, the finish is answered only once it resolves. */
let finishGate: Promise<void> | null = null;
/** The panel's disk is full for the files of these names. */
const full = new Set<string>();
/** While set, the job that puts a file in place says it runs, this far. */
let jobAt: number | null = null;

class FakeXhr {
  timeout = 0;
  status = 0;
  responseText = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  upload = { addEventListener: () => {} };
  private url = "";
  private headers: Record<string, string> = {};
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v;
  }
  abort() {
    open--;
    this.onabort?.();
  }
  send(blob: Blob) {
    requests.push({ method: "PUT", url: this.url, headers: this.headers });
    open++;
    most = Math.max(most, open);
    const name = names.get(this.headers["X-Upload-Id"]) ?? "";
    held.push({
      name,
      release: () => {
        open--;
        if (full.has(name)) {
          this.status = 507;
          this.responseText = JSON.stringify({ error: "full", code: "DISK_FULL" });
        } else if (name === "c.txt") {
          this.status = 400;
          this.responseText = JSON.stringify({ error: REFUSAL });
        } else if (name === "busy.txt") {
          this.status = 429;
          this.responseText = JSON.stringify({ error: "You have 3 uploads open already", code: "UPLOADS_OPEN" });
        } else {
          this.status = 200;
          this.responseText = JSON.stringify({ size: blob.size });
        }
        this.onload?.();
      },
    });
  }
}

beforeEach(() => {
  open = 0;
  most = 0;
  held = [];
  jobGate = null;
  finishGate = null;
  jobAt = null;
  requests = [];
  names.clear();
  full.clear();
  jobPolling.everyMs = 0;
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  const uuid = vi.spyOn(crypto, "randomUUID");
  let n = 0;
  uuid.mockImplementation(() => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith("/api/jobs/")) {
        await jobGate;
        if (jobAt !== null) return Response.json({ status: "running", progress: jobAt });
        return Response.json({ status: "done", result: {} });
      }
      if (u.endsWith("/finish")) {
        requests.push({ method: "POST", url: u, headers: {}, body: String(init?.body) });
        await finishGate;
        return Response.json({ jobId: "j" }, { status: 202 });
      }
      if (init?.method === "DELETE") {
        requests.push({ method: "DELETE", url: u, headers: {} });
        return new Response(null, { status: 204 });
      }
      return Response.json([]);
    }),
  );
});

afterEach(() => {
  jobPolling.everyMs = everyMs;
  vi.restoreAllMocks();
  delete (globalThis as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  cleanup();
  vi.unstubAllGlobals();
});

// State updates the release causes belong inside act.
const letGo = (h: Held) => act(async () => h.release());

const idOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function chooseFiles(container: HTMLElement, files: File[]) {
  const input = await waitFor(() => {
    const found = container.querySelector('input[type="file"]');
    expect(found).toBeTruthy();
    return found as HTMLInputElement;
  });
  // Upload ids are handed out in the order the files start.
  files.forEach((f, i) => names.set(idOf(i + 1), f.name));
  fireEvent.change(input, { target: { files } });
}

describe("files chosen to upload", () => {
  it("that stopped at a full disk go on as they were when the user says so; one refused for good does not", async () => {
    full.add("a.txt").add("b.txt");
    const { container } = render(<ServerFilesTab serverId="s1" />);
    await chooseFiles(container, ["a.txt", "b.txt", "c.txt", "d.txt"].map((name) => new File(["x"], name)));
    for (let released = 0; released < 4; released++) {
      await waitFor(() => expect(held.length).toBeGreaterThan(released));
      await letGo(held[released]);
    }
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const [said, options] = vi.mocked(toast.error).mock.lastCall as unknown as [string, {
      id: string;
      action: { label: string; onClick: (e: { preventDefault(): void }) => void };
      cancel: { label: string; onClick: () => void };
    }];
    expect(said).toContain("The disk is full");
    const deletes = () => requests.filter((r) => r.method === "DELETE").map((r) => r.url);
    // Only the one refused for good is let go of.
    expect(deletes()).toEqual([`/api/servers/s1/uploads/${idOf(3)}`]);

    full.clear();
    await act(async () => options.action.onClick({ preventDefault() {} }));
    expect(toast.dismiss).toHaveBeenCalledWith(options.id);
    await waitFor(() => expect(held).toHaveLength(6));
    await letGo(held[4]);
    await letGo(held[5]);
    await waitFor(() => expect(requests.filter((r) => r.url.endsWith("/finish"))).toHaveLength(3));
    const again = requests.filter((r) => r.method === "PUT").slice(4);
    expect(again.map((r) => r.headers["X-Upload-Id"]).sort()).toEqual([idOf(1), idOf(2)]);
    expect(deletes()).toHaveLength(1);
  });

  it("go up two at a time, and one that fails says what the panel answered", async () => {
    const { container } = render(<ServerFilesTab serverId="s1" />);
    const files = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"].map((name) => new File(["x"], name));
    await chooseFiles(container, files);

    for (let released = 0; released < files.length; released++) {
      await waitFor(() => expect(held.length).toBeGreaterThan(released));
      // Nothing more than two waits for the panel at once.
      await new Promise((res) => setTimeout(res, 10));
      expect(open).toBeLessThanOrEqual(2);
      await letGo(held[released]);
    }
    expect(most).toBe(2);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const said = vi.mocked(toast.error).mock.calls[0][0] as string;
    expect(said).toContain("c.txt");
    expect(said).toContain(REFUSAL);
    // The others went up all the same.
    expect(held).toHaveLength(5);
  });

  it("sends each file in pieces, then finishes it into its path", async () => {
    const { container } = render(<ServerFilesTab serverId="s1" />);
    await chooseFiles(container, [new File(["x"], "a.txt")]);
    await waitFor(() => expect(held).toHaveLength(1));
    await letGo(held[0]);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Uploaded"));
    expect(requests.map((r) => [r.method, r.url, r.body])).toEqual([
      ["PUT", `/api/servers/s1/uploads/${idOf(1)}`, undefined],
      ["POST", `/api/servers/s1/uploads/${idOf(1)}/finish`, JSON.stringify({ path: "a.txt" })],
    ]);
    expect(requests[0].headers).toMatchObject({ "X-Upload-Purpose": "file", "X-Upload-Size": "1" });
  });

  it("says when all went up", async () => {
    const { container } = render(<ServerFilesTab serverId="s1" />);
    await chooseFiles(container, [new File(["x"], "a.txt"), new File(["y"], "b.txt")]);
    await waitFor(() => expect(held).toHaveLength(2));
    for (const h of held) await letGo(h);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("2 files uploaded"));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("shows each file's progress and cancels one", async () => {
    const { container, getByText, getAllByLabelText, queryByText } = render(<ServerFilesTab serverId="s1" />);
    await chooseFiles(container, [new File(["x"], "a.txt"), new File(["y"], "b.txt")]);
    await waitFor(() => expect(held).toHaveLength(2));
    expect(getByText("a.txt: 0%")).toBeTruthy();
    expect(getByText("b.txt: 0%")).toBeTruthy();

    await act(async () => {
      fireEvent.click(getAllByLabelText(/^Cancel upload/)[0]);
    });
    await waitFor(() => expect(queryByText("a.txt: 0%")).toBeNull());
    expect(requests).toContainEqual(expect.objectContaining({ method: "DELETE", url: `/api/servers/s1/uploads/${idOf(1)}` }));
    // The other goes on.
    expect(getByText("b.txt: 0%")).toBeTruthy();
    await letGo(held[1]);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Uploaded"));
    // A cancel the user asked for is not an error.
    expect(toast.error).not.toHaveBeenCalled();
    await waitFor(() => expect(queryByText("b.txt: 0%")).toBeNull());
  });

  it("offers no cancel once the panel is finishing the file", async () => {
    let open!: () => void;
    jobGate = new Promise<void>((resolve) => (open = resolve));
    const { container, getByText, queryByLabelText } = render(<ServerFilesTab serverId="s1" />);
    await chooseFiles(container, [new File(["x"], "a.txt")]);
    await waitFor(() => expect(held).toHaveLength(1));
    expect(queryByLabelText("Cancel upload: a.txt")).toBeTruthy();
    await letGo(held[0]);
    await waitFor(() => expect(getByText("a.txt: finishing… 50%")).toBeTruthy());
    expect(queryByLabelText("Cancel upload: a.txt")).toBeNull();
    await act(async () => open());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Uploaded"));
  });

  it("fills its bar only once the file is in place: the pieces fill the first half, putting it in place the second", async () => {
    // A bar full while the panel has yet to hand the file over (on a node,
    // the longer part) would say it is there.
    let answer!: () => void;
    finishGate = new Promise<void>((resolve) => (answer = resolve));
    jobAt = 40;
    const { container, getByText } = render(<ServerFilesTab serverId="s1" />);
    await chooseFiles(container, [new File(["x"], "a.txt")]);
    await waitFor(() => expect(held).toHaveLength(1));
    const bar = () => (getByText(/^a\.txt: /).closest("li")!.querySelector(".bg-primary") as HTMLElement).style.width;
    expect(getByText("a.txt: 0%")).toBeTruthy();
    expect(bar()).toBe("0%");

    // Every piece is there, and the hand-over has not started: the text says what the bar shows.
    await letGo(held[0]);
    await waitFor(() => expect(requests.some((r) => r.url.endsWith("/finish"))).toBe(true));
    await waitFor(() => expect(getByText("a.txt: 50%")).toBeTruthy());
    expect(bar()).toBe("50%");

    await act(async () => answer());
    await waitFor(() => expect(getByText("a.txt: finishing… 70%")).toBeTruthy());
    expect(bar()).toBe("70%");
    jobAt = null;
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Uploaded"));
  });

  it("says in the user's words that too many uploads are open, and lets go of the upload", async () => {
    const { container } = render(<ServerFilesTab serverId="s1" />);
    await chooseFiles(container, [new File(["x"], "busy.txt")]);
    await waitFor(() => expect(held).toHaveLength(1));
    await letGo(held[0]);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const said = vi.mocked(toast.error).mock.calls[0][0] as string;
    expect(said).toContain("busy.txt");
    expect(said).toContain("You already have 3 uploads open. Wait until one has finished.");
    expect(requests).toContainEqual(expect.objectContaining({ method: "DELETE", url: `/api/servers/s1/uploads/${idOf(1)}` }));
  });
});
