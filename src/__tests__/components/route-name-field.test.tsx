// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";

// The wizards read what the name check found from a ref when Next is
// pressed. The ref must hold the answer as soon as the panel gives it, not
// only once the page has shown it: in between, Next went on past a taken
// name.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
const actions = vi.hoisted(() => ({ checkRouteNameAction: vi.fn() }));
vi.mock("@/app/(app)/actions/servers", () => actions);

import { RouteNameField, type NameStatus } from "@/components/servers/connection-choice";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the name field's status for the wizard", () => {
  it("holds a taken name as soon as the panel answers, before the page shows it", async () => {
    vi.useFakeTimers();
    let answer: (free: boolean) => void = () => {};
    actions.checkRouteNameAction.mockImplementation(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const statusRef: { current: NameStatus } = { current: "idle" };
    render(
      <RouteNameField
        id="n"
        projectKey="proj"
        hostId="h1"
        name="lobby"
        onNameChange={() => {}}
        address={null}
        statusRef={statusRef}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(actions.checkRouteNameAction).toHaveBeenCalledTimes(1);
    expect(statusRef.current).toBe("checking");

    // The answer arrives; React has not rendered it yet.
    answer(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(statusRef.current).toBe("taken");
  });

  it("holds an invalid name at once", () => {
    const statusRef: { current: NameStatus } = { current: "idle" };
    render(
      <RouteNameField id="n" projectKey="proj" hostId="h1" name="-bad-" onNameChange={() => {}} address={null} statusRef={statusRef} />,
    );
    expect(statusRef.current).toBe("invalid");
  });
});
