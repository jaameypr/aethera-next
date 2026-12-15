// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { LoginForm } from "@/app/(auth)/login/login-form";
import SetupPage from "@/app/(auth)/setup/page";

// A proxy that hides the panel's address makes its own pages look like
// another site's. The first write is the login (or the first setup): there
// the user is told what to do, in their language.

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("de"));
  return { useLocale: () => ({ locale: "de", t, setLocale: vi.fn(), isPending: false }) };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function panelRefuses() {
  // The login's checkbox measures itself; jsdom has nothing to measure with.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Response.json({ error: "English", code: "CROSS_ORIGIN" }, { status: 403 })
        : Response.json({ needsSetup: true }),
    ),
  );
}

describe("a write the panel takes for another site's", () => {
  it("is explained at the login", async () => {
    panelRefuses();
    const { container } = render(<LoginForm />);

    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => expect(screen.getByText(/X-Forwarded-Host/)).toBeTruthy());
    expect(screen.queryByText("English")).toBeNull();
  });

  it("is explained at the first setup", async () => {
    panelRefuses();
    const { container } = render(<SetupPage />);
    await waitFor(() => expect(container.querySelector("form")).toBeTruthy());
    for (const field of container.querySelectorAll<HTMLInputElement>("input")) {
      if (field.id.toLowerCase().includes("password")) fireEvent.change(field, { target: { value: "long-enough-1" } });
    }

    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => expect(screen.getByText(/X-Forwarded-Host/)).toBeTruthy());
  });
});
