// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor, fireEvent, act } from "@testing-library/react";

// An add-on goes up in pieces as its kind (mod, plugin, datapack), with its
// progress shown and a cancel until the panel puts it in place. A cancel the
// user asked for is not an error.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), dismiss: vi.fn() } }));

import { toast } from "sonner";
import { jobPolling } from "@/components/backups/follow-job";
import { ServerAddonsTab } from "@/components/servers/ServerAddonsTab";

interface Held {
  release: (status?: number, body?: unknown) => void;
}

let held: Held[] = [];
let requests: { method: string; url: string; headers: Record<string, string>; body?: string }[] = [];
const everyMs = jobPolling.everyMs;
let jobGate: Promise<void> | null = null;
let jobEnds: { status: string; error?: string; result?: unknown } = { status: "done" };
/** While set, the finish is answered only once it resolves. */
let finishGate: Promise<void> | null = null;
/** While set, the job that puts the add-on in place says it runs, this far. */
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
    this.onabort?.();
  }
  send(blob: Blob) {
    requests.push({ method: "PUT", url: this.url, headers: this.headers });
    held.push({
      release: (status = 200, body: unknown = { size: blob.size }) => {
        this.status = status;
        this.responseText = JSON.stringify(body);
        this.onload?.();
      },
    });
  }
}

beforeEach(() => {
  held = [];
  jobGate = null;
  finishGate = null;
  jobAt = null;
  jobEnds = { status: "done" };
  requests = [];
  jobPolling.everyMs = 0;
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith("/api/jobs/")) {
        await jobGate;
        if (jobAt !== null) return Response.json({ status: "running", progress: jobAt });
        return Response.json(jobEnds);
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

const letGo = (h: Held) => act(async () => h.release());

async function choose(container: HTMLElement, file: File, section = 0) {
  const input = await waitFor(() => {
    const found = container.querySelectorAll('input[type="file"]')[section];
    expect(found).toBeTruthy();
    return found as HTMLInputElement;
  });
  fireEvent.change(input, { target: { files: [file] } });
}

describe("an add-on chosen to upload", () => {
  it("goes up in pieces as a mod, then is finished with its file name", async () => {
    const { container } = render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);
    await choose(container, new File(["x"], "cool.jar"));
    await waitFor(() => expect(held).toHaveLength(1));
    await letGo(held[0]);

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("cool.jar uploaded"));
    const sent = requests.filter((r) => r.method !== "DELETE");
    expect(sent[0].headers).toMatchObject({ "X-Upload-Purpose": "mod", "X-Upload-Size": "1" });
    expect(sent[1]).toMatchObject({ method: "POST", body: JSON.stringify({ filename: "cool.jar" }) });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("that stopped at a full disk goes on as it was when the user says so, or is let go of", async () => {
    const { container } = render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);
    await choose(container, new File(["x"], "cool.jar"));
    await waitFor(() => expect(held).toHaveLength(1));
    await act(async () => held[0].release(507, { error: "full", code: "DISK_FULL" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const offered = () => vi.mocked(toast.error).mock.lastCall as unknown as [string, {
      id: string;
      duration: number;
      action: { label: string; onClick: (e: { preventDefault(): void }) => void };
      cancel: { label: string; onClick: () => void };
    }];
    const [said, options] = offered();
    expect(said).toBe("The disk is full. Free up some space and try again.");
    expect([options.action.label, options.cancel.label, options.duration]).toEqual(["Try again", "Discard", Infinity]);
    expect(requests.filter((r) => r.method === "DELETE")).toEqual([]);

    await act(async () => options.action.onClick({ preventDefault() {} }));
    expect(toast.dismiss).toHaveBeenCalledWith(options.id);
    await waitFor(() => expect(held).toHaveLength(2));
    const id = requests[0].headers["X-Upload-Id"];
    expect(requests[1].headers).toMatchObject({ "X-Upload-Id": id, "X-Upload-Purpose": "mod" });
    await act(async () => held[1].release(507, { error: "full", code: "DISK_FULL" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));

    offered()[1].cancel.onClick();
    await waitFor(() => expect(requests.at(-1)).toMatchObject({ method: "DELETE", url: `/api/servers/s1/uploads/${id}` }));
  });

  it("goes up as a datapack from the datapacks section", async () => {
    const { container } = render(<ServerAddonsTab serverId="s1" modLoader="vanilla" />);
    await choose(container, new File(["x"], "p.zip"));
    await waitFor(() => expect(held).toHaveLength(1));
    expect(requests[0].headers).toMatchObject({ "X-Upload-Purpose": "datapack" });
    await letGo(held[0]);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("p.zip uploaded"));
  });

  it("is cancelled without an error, and the upload button is usable again", async () => {
    const { container, getByText, getAllByText, getByLabelText, queryByLabelText } = render(
      <ServerAddonsTab serverId="s1" modLoader="fabric" />,
    );
    await choose(container, new File(["x"], "cool.jar"));
    await waitFor(() => expect(held).toHaveLength(1));
    expect(getByText("0%")).toBeTruthy();

    await act(async () => {
      fireEvent.click(getByLabelText("Cancel upload"));
    });

    await waitFor(() => expect(queryByLabelText("Cancel upload")).toBeNull());
    expect(requests).toContainEqual(expect.objectContaining({ method: "DELETE" }));
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(getAllByText("Uploading")).toHaveLength(2);
  });

  it("offers no cancel once the panel is putting it in place", async () => {
    let open!: () => void;
    jobGate = new Promise<void>((resolve) => (open = resolve));
    const { container, getByText, queryByLabelText } = render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);
    await choose(container, new File(["x"], "cool.jar"));
    await waitFor(() => expect(held).toHaveLength(1));
    expect(queryByLabelText("Cancel upload")).toBeTruthy();
    await letGo(held[0]);
    await waitFor(() => expect(getByText("finishing… 50%")).toBeTruthy());
    expect(queryByLabelText("Cancel upload")).toBeNull();
    await act(async () => open());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("cool.jar uploaded"));
  });

  it("fills its bar only once it is in place: the pieces fill the first half, the hand-over the second", async () => {
    let answer!: () => void;
    finishGate = new Promise<void>((resolve) => (answer = resolve));
    jobAt = 40;
    const { container, getByTestId, getByText } = render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);
    await choose(container, new File(["x"], "cool.jar"));
    await waitFor(() => expect(held).toHaveLength(1));
    const bar = () => getByTestId("upload-bar").style.width;
    expect(bar()).toBe("0%");

    // Every piece is there, and the hand-over to the server's host has not
    // started: the text beside the bar says what it shows.
    await letGo(held[0]);
    await waitFor(() => expect(requests.some((r) => r.url.endsWith("/finish"))).toBe(true));
    expect(bar()).toBe("50%");
    expect(getByText("50%")).toBeTruthy();

    await act(async () => answer());
    await waitFor(() => expect(bar()).toBe("70%"));
    expect(getByText("finishing… 70%")).toBeTruthy();

    jobAt = null;
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("cool.jar uploaded"));
  });

  it("says in the user's language that the server must be stopped, from the job's code", async () => {
    jobEnds = {
      status: "error",
      error: "Server must be stopped for this operation",
      result: { canRetry: false, code: "SERVER_NOT_STOPPED" },
    };
    const { container } = render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);
    await choose(container, new File(["x"], "cool.jar"));
    await waitFor(() => expect(held).toHaveLength(1));
    await letGo(held[0]);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Stop the server before uploading this."));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says what the panel answered when the hand-over fails without a code", async () => {
    jobEnds = { status: "error", error: "The disk is full", result: { canRetry: false } };
    const { container } = render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);
    await choose(container, new File(["x"], "cool.jar"));
    await waitFor(() => expect(held).toHaveLength(1));
    await letGo(held[0]);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The disk is full"));
  });
});

describe("the mod the routing keeps", () => {
  const LIST = [
    { name: "proxy", filename: "proxy-protocol-support.jar", size: 10, modifiedAt: "2026-01-01", enabled: true, keptByRouting: true },
    { name: "cool", filename: "cool.jar", size: 10, modifiedAt: "2026-01-01", enabled: true },
  ];

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        requests.push({ method: init?.method ?? "GET", url: String(url), headers: {} });
        if (init?.method === "DELETE" || init?.method === "PATCH") {
          return Response.json({ error: "Kept by routing", code: "KEPT_BY_ROUTING" }, { status: 409 });
        }
        return Response.json(String(url).endsWith("/mods") ? LIST : []);
      }),
    );
  });

  it("is marked, and offers no remove and no switch, while another mod offers both", async () => {
    const { findByText, getAllByTitle, container } = render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);
    await findByText("proxy-protocol-support.jar");

    expect(await findByText("Kept by routing: passes players' addresses on")).toBeTruthy();
    // The mods section: one row with its two buttons (switch, remove); the kept row has none.
    const rows = [...container.querySelectorAll("li")].filter((li) => li.textContent?.includes(".jar"));
    const kept = rows.find((li) => li.textContent?.includes("proxy-protocol-support"))!;
    const other = rows.find((li) => li.textContent?.includes("cool.jar"))!;
    expect(kept.querySelectorAll("button")).toHaveLength(0);
    expect(other.querySelectorAll("button")).toHaveLength(2);
    expect(getAllByTitle("Disable").length).toBeGreaterThan(0);
  });

  it("says why when the panel refuses to remove a kept mod", async () => {
    const { findByText, container } = render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);
    await findByText("cool.jar");
    const other = [...container.querySelectorAll("li")].find((li) => li.textContent?.includes("cool.jar"))!;
    const buttons = other.querySelectorAll("button");
    fireEvent.click(buttons[buttons.length - 1]);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Routing keeps this mod")),
    );
  });

  it("says why when the panel refuses to switch a kept mod off", async () => {
    const { findByText, container } = render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);
    await findByText("cool.jar");
    const other = [...container.querySelectorAll("li")].find((li) => li.textContent?.includes("cool.jar"))!;
    fireEvent.click(other.querySelectorAll("button")[0]);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Routing keeps this mod")),
    );
  });
});
