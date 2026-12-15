// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import type { Locale } from "@/lib/i18n/index";

// Admin → Users: an account that owns networks is not deleted, and the page
// says which networks, and what to do instead, in the user's language (#57).

const lang = vi.hoisted(() => ({ locale: "en" }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  return {
    useLocale: () => ({
      locale: lang.locale,
      t: i18n.buildT(i18n.getTranslations(lang.locale as Locale)),
      setLocale: vi.fn(),
      isPending: false,
    }),
  };
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const actions = vi.hoisted(() => ({ deleteUserAction: vi.fn() }));
vi.mock("@/app/(app)/actions/admin", () => ({
  createUserAction: vi.fn(),
  updateUserAction: vi.fn(),
  enableUserAction: vi.fn(),
  disableUserAction: vi.fn(),
  resetUserPasswordAction: vi.fn(),
  setImportLimitAction: vi.fn(),
  deleteUserAction: actions.deleteUserAction,
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import { AdminUsersPanel } from "@/components/admin/users-panel";

const BOB = {
  _id: "65f0000000000000000000a1",
  username: "bob",
  email: "bob@test.com",
  enabled: true,
  roles: [],
  permissions: [],
};
const props = { initialUsers: [BOB], roles: [], imports: { limit: 0, canEditLimit: false, totals: {} } } as unknown as ComponentProps<typeof AdminUsersPanel>;

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(cleanup);

async function deleteBob() {
  render(<AdminUsersPanel {...props} />);
  fireEvent.click(screen.getByTitle(lang.locale === "en" ? "Delete" : "Löschen"));
  const buttons = within(screen.getByRole("dialog")).getAllByRole("button");
  fireEvent.click(buttons[buttons.length - 1]);
}

describe("deleting a user who owns networks", () => {
  it.each([
    ["en", "Disable the account instead"],
    ["de", "Deaktiviere das Konto stattdessen"],
  ])("says which networks and what to do instead (%s), and keeps the user in the list", async (locale, advice) => {
    lang.locale = locale;
    actions.deleteUserAction.mockResolvedValue({ ownedNetworks: ["alpha", "Lobby net"] });
    await deleteBob();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    const text = String(toast.error.mock.calls[0][0]);
    expect(text).toContain("bob");
    expect(text).toContain("alpha, Lobby net");
    expect(text).toContain(advice);
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByText("bob")).toBeTruthy();
  });

  it("takes a deleted user off the list as before", async () => {
    lang.locale = "en";
    actions.deleteUserAction.mockResolvedValue(undefined);
    await deleteBob();
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("bob")).toBeNull();
  });
});
