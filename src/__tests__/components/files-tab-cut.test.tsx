// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

// A folder with more entries than a file tree may hold is listed in part,
// and says so: it does not look like all there is.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { ServerFilesTab } from "@/components/servers/ServerFilesTab";

const entry = (name: string, path = name) => ({ name, path, isDirectory: false, size: 1, modifiedAt: 1 });

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json([
        {
          name: "logs",
          path: "logs",
          isDirectory: true,
          size: 0,
          modifiedAt: 1,
          truncated: true,
          children: [entry("a.log", "logs/a.log")],
        },
        { name: "config", path: "config", isDirectory: true, size: 0, modifiedAt: 1, children: [entry("b.toml", "config/b.toml")] },
      ]),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a folder listed in part", () => {
  it("says that not all of its entries are shown, and a whole one does not", async () => {
    render(<ServerFilesTab serverId="s1" />);
    await waitFor(() => expect(screen.getByText("a.log")).toBeTruthy());
    expect(screen.getByText("b.toml")).toBeTruthy();
    expect(screen.getAllByText("Not all entries are shown")).toHaveLength(1);
  });
});
