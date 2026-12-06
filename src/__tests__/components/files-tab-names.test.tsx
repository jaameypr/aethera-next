// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

// The names in a server's file list come from its host; for a server on a
// node, from a runner the panel does not trust. They are shown as the text
// they are, never as markup.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { ServerFilesTab } from "@/components/servers/ServerFilesTab";

const NAME = '<img src="x" onerror="window.__owned = 1">.txt';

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
        { name: NAME, path: NAME, isDirectory: false, size: 1, modifiedAt: 1 },
        {
          name: "<b>folder</b>",
          path: "<b>folder</b>",
          isDirectory: true,
          size: 0,
          modifiedAt: 1,
          children: [],
        },
      ]),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a file list", () => {
  it("shows a name as the text it is", async () => {
    const { container } = render(<ServerFilesTab serverId="s1" />);
    await waitFor(() => expect(screen.getByText(NAME)).toBeTruthy());
    expect(screen.getByText("<b>folder</b>")).toBeTruthy();
    expect(container.querySelector('img[src="x"]')).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect((window as { __owned?: number }).__owned).toBeUndefined();
  });
});
