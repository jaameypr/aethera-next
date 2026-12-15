// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

// A refused change of one's password is said in the user's words, and to who
// does not see the dialog: the server's English text is nobody's here (a
// built panel would show no text at all for an error an action throws).

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("de"));
  return { useLocale: () => ({ locale: "de", t, setLocale: vi.fn(), isPending: false }) };
});
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const profile = vi.hoisted(() => ({ changePasswordAction: vi.fn() }));
vi.mock("@/app/(app)/actions/profile", () => profile);

import { UserProfileDialog } from "@/components/layout/user-profile-dialog";

afterEach(cleanup);

function submit() {
  const onOpenChange = vi.fn();
  render(<UserProfileDialog open onOpenChange={onOpenChange} userId="u1" />);
  const type = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  type("Aktuelles Passwort", "not-the-password");
  type("Neues Passwort", "a-new-password");
  type("Neues Passwort bestätigen", "a-new-password");
  fireEvent.click(screen.getByRole("button", { name: "Passwort ändern" }));
  return onOpenChange;
}

describe("the dialog to change one's password", () => {
  it("says that the current one is wrong, and stays open", async () => {
    profile.changePasswordAction.mockResolvedValue({ refusal: "WRONG_PASSWORD" });
    const onOpenChange = submit();
    expect((await screen.findByRole("alert")).textContent).toBe("Das aktuelle Passwort stimmt nicht.");
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("closes once it is changed", async () => {
    profile.changePasswordAction.mockResolvedValue({ success: true });
    const onOpenChange = submit();
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
