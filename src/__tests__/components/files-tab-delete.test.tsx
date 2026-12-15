// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, act } from "@testing-library/react";
import { toast } from "sonner";
import { SERVER_FOLDER_ITSELF, SERVER_FOLDER_ITSELF_TEXT } from "@/host/rules/server-folder";
import { OUTSIDE_SERVER_DIR_TEXT } from "@/host/paths";

// A delete the panel refuses before it asks any host (the server's folder
// itself, or a path outside it) is said in the user's words, by its code.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { ServerFilesTab } from "@/components/servers/ServerFilesTab";

let refusal: { error: string; code: string } = { error: "", code: "" };

beforeEach(() => {
  vi.mocked(toast.error).mockClear();
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "DELETE"
        ? Response.json(refusal, { status: 400 })
        : Response.json([{ name: "a.txt", path: "a.txt", isDirectory: false, size: 1, modifiedAt: 1 }]),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function deleteA() {
  render(<ServerFilesTab serverId="s1" />);
  const name = await waitFor(() => screen.getByText("a.txt"));
  const trash = name.closest("div")!.querySelectorAll("button")[1];
  await act(async () => fireEvent.click(trash));
  await act(async () => fireEvent.click(await screen.findByRole("button", { name: "Delete" })));
}

describe("a delete the panel refuses", () => {
  it.each([
    [SERVER_FOLDER_ITSELF, SERVER_FOLDER_ITSELF_TEXT, "The server's folder itself cannot be deleted; delete what is in it"],
    ["OUTSIDE_SERVER_DIR", OUTSIDE_SERVER_DIR_TEXT, "Only files and folders inside the server's folder can be deleted"],
  ])("is said in the user's words for %s", async (code, error, said) => {
    refusal = { error, code };
    await deleteA();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(said));
  });

  it("is said as the panel said it for any other code", async () => {
    refusal = { error: "Server must be stopped", code: "SERVER_RUNNING" };
    await deleteA();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Server must be stopped"));
  });
});
