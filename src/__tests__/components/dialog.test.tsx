// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";

// Every dialog of the panel: it gives the focus back to what opened it, also
// where a state opened it, and its closing button speaks the user's language.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("de"));
  return { useLocale: () => ({ locale: "de", t, setLocale: vi.fn(), isPending: false }) };
});

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

beforeAll(() => {
  // jsdom has none of what a menu of Radix asks for.
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterEach(cleanup);

function Page({ goes = false }: { goes?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {!(goes && open) && (
        <button type="button" onClick={() => setOpen(true)}>
          Löschen
        </button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger>Mehr</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={() => setOpen(true)}>Umbenennen</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Frage</DialogTitle>
        </DialogContent>
      </Dialog>
    </>
  );
}

async function press(name: string) {
  const button = screen.getByRole("button", { name });
  button.focus();
  await act(async () => fireEvent.click(button));
}
/** Radix gives the focus on after the dialog went. */
const settle = () => act(async () => new Promise((r) => setTimeout(r, 20)));

describe("a dialog that a state opens", () => {
  it("gives the focus back to the button", async () => {
    render(<Page />);
    await press("Löschen");
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Schließen" })));
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Löschen" }));
  });

  it("gives it to a menu's button where an entry of the menu opened it", async () => {
    render(<Page />);
    const more = screen.getByRole("button", { name: "Mehr" });
    more.focus();
    await act(async () => fireEvent.keyDown(more, { key: "Enter" }));
    const entry = await screen.findByRole("menuitem", { name: "Umbenennen" });
    entry.focus();
    await act(async () => fireEvent.click(entry));
    await settle();
    await act(async () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }));
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Mehr" }));
  });

  it("does not look for a button that went meanwhile", async () => {
    render(<Page goes />);
    await press("Löschen");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Schließen" })));
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
