// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

// A download goes to the browser as a link, which shows nothing of a
// refusal. So the page asks first whether it may start, and shows why not.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { toast } from "sonner";
import { ServerFilesTab } from "@/components/servers/ServerFilesTab";

const REFUSAL = "You have 2 downloads open already; try again when a download has finished";

let checkAnswer: Response;
let clicked: string[] = [];

beforeEach(() => {
  clicked = [];
  vi.mocked(toast.error).mockClear();
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this.getAttribute("href") ?? "");
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.endsWith("?download=check")) return checkAnswer;
      // The file is too large to open: offered as a download.
      if (u.endsWith("/files/world.zip")) return Response.json({ error: "too large" }, { status: 413 });
      return Response.json([{ name: "world.zip", path: "world.zip", isDirectory: false, size: 1, modifiedAt: 1 }]);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Opens the file, which is offered as a download, and takes the offer. */
async function download(): Promise<void> {
  render(<ServerFilesTab serverId="s1" />);
  await waitFor(() => expect(screen.getByText("world.zip")).toBeTruthy());
  fireEvent.click(screen.getByText("world.zip"));
  await waitFor(() => expect(toast.error).toHaveBeenCalled());
  const offer = vi.mocked(toast.error).mock.calls[0][1] as unknown as { action: { onClick: () => void } };
  vi.mocked(toast.error).mockClear();
  offer.action.onClick();
}

describe("a download", () => {
  it("that may not start says why, and does not start", async () => {
    checkAnswer = Response.json({ error: REFUSAL }, { status: 400 });
    await download();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REFUSAL));
    expect(clicked).toEqual([]);
  });

  it("that may start starts", async () => {
    checkAnswer = Response.json({ ok: true });
    await download();
    await waitFor(() => expect(clicked).toEqual(["/api/servers/s1/files/world.zip?download=true"]));
    expect(toast.error).not.toHaveBeenCalled();
  });
});
