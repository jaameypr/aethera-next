// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

// The buttons of an add-on carry a name a screen reader can say, in the
// user's language: which add-on, and what the button does to it.

const locale = vi.hoisted(() => ({ lang: "en" as "en" | "de" }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  return {
    useLocale: () => ({
      locale: locale.lang,
      t: i18n.buildT(i18n.getTranslations(locale.lang)),
      setLocale: vi.fn(),
      isPending: false,
    }),
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { ServerAddonsTab } from "@/components/servers/ServerAddonsTab";

const ITEMS = [
  { name: "cool", filename: "cool.jar", size: 10, modifiedAt: "2026-01-01T00:00:00.000Z", enabled: true },
  { name: "old", filename: "old.jar", size: 10, modifiedAt: "2026-01-01T00:00:00.000Z", enabled: false },
];

/** The list of one kind of add-on; every other kind is empty. */
function answer(type: "mods" | "plugins", items: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => Response.json(String(url).endsWith(`/${type}`) ? items : [])),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  locale.lang = "en";
});

describe("the buttons of an add-on", () => {
  it("say which add-on they switch on or off and remove", async () => {
    answer("mods", ITEMS);
    render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);

    const off = await screen.findByRole("button", { name: "Disable cool.jar" });
    expect(off.getAttribute("title")).toBe("Disable");
    const on = screen.getByRole("button", { name: "Enable old.jar" });
    expect(on.getAttribute("title")).toBe("Enable");

    const remove = screen.getByRole("button", { name: "Remove cool.jar" });
    expect(remove.getAttribute("title")).toBe("Remove");
    expect(screen.getByRole("button", { name: "Remove old.jar" })).toBeTruthy();
  });

  it("say it in German too", async () => {
    locale.lang = "de";
    answer("mods", ITEMS);
    render(<ServerAddonsTab serverId="s1" modLoader="fabric" />);

    expect(await screen.findByRole("button", { name: "cool.jar deaktivieren" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "old.jar aktivieren" })).toBeTruthy();
    const remove = screen.getByRole("button", { name: "cool.jar entfernen" });
    expect(remove.getAttribute("title")).toBe("Entfernen");
  });

  it("of a plugin, which has no switch, still name the remove button", async () => {
    answer("plugins", [ITEMS[0]]);
    render(<ServerAddonsTab serverId="s1" modLoader="paper" />);

    expect(await screen.findByRole("button", { name: "Remove cool.jar" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disable cool.jar" })).toBeNull();
  });
});
