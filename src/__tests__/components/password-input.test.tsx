// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

import { PasswordInput } from "@/components/ui/password-input";

afterEach(cleanup);

it("the button that shows the password has a name, and says whether it is pressed", () => {
  render(<PasswordInput aria-label="Password" />);
  const field = screen.getByLabelText<HTMLInputElement>("Password");
  const button = screen.getByRole("button", { name: "Show password" });
  expect([field.type, button.getAttribute("aria-pressed")]).toEqual(["password", "false"]);
  fireEvent.click(button);
  expect([field.type, button.getAttribute("aria-pressed")]).toEqual(["text", "true"]);
});
