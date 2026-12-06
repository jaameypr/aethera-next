// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor, fireEvent } from "@testing-library/react";

// Files chosen or dropped to upload go up a few at a time: on a node each
// takes one of a few transfer slots. One that fails says what the panel
// answered, not only its name.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { toast } from "sonner";
import { ServerFilesTab } from "@/components/servers/ServerFilesTab";

const REFUSAL = "The node has too many transfers at once; try again shortly";

let open = 0;
let most = 0;
let releases: (() => void)[] = [];

beforeEach(() => {
  open = 0;
  most = 0;
  releases = [];
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json([]);
      open++;
      most = Math.max(most, open);
      const name = decodeURIComponent(String(url).split("/").pop()!);
      return new Promise<Response>((resolve) =>
        releases.push(() => {
          open--;
          resolve(
            name === "c.txt"
              ? Response.json({ error: REFUSAL }, { status: 400 })
              : Response.json({ success: true }, { status: 201 }),
          );
        }),
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("files chosen to upload", () => {
  it("go up two at a time, and one that fails says what the panel answered", async () => {
    const { container } = render(<ServerFilesTab serverId="s1" />);
    const input = await waitFor(() => {
      const found = container.querySelector('input[type="file"]');
      expect(found).toBeTruthy();
      return found as HTMLInputElement;
    });
    const files = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"].map((name) => new File(["x"], name));
    fireEvent.change(input, { target: { files } });

    for (let released = 0; released < files.length; released++) {
      await waitFor(() => expect(releases.length).toBeGreaterThan(released));
      // Nothing more than two waits for the panel at once.
      await new Promise((res) => setTimeout(res, 10));
      expect(open).toBeLessThanOrEqual(2);
      releases[released]();
    }
    expect(most).toBe(2);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const said = vi.mocked(toast.error).mock.calls[0][0] as string;
    expect(said).toContain("c.txt");
    expect(said).toContain(REFUSAL);
    // The others went up all the same.
    expect(releases).toHaveLength(5);
  });

  it("says when all went up", async () => {
    const { container } = render(<ServerFilesTab serverId="s1" />);
    const input = await waitFor(() => {
      const found = container.querySelector('input[type="file"]');
      expect(found).toBeTruthy();
      return found as HTMLInputElement;
    });
    fireEvent.change(input, { target: { files: [new File(["x"], "a.txt"), new File(["y"], "b.txt")] } });
    await waitFor(() => expect(releases).toHaveLength(2));
    releases.forEach((release) => release());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("2 files uploaded"));
    expect(toast.error).not.toHaveBeenCalled();
  });
});
