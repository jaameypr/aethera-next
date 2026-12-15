// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, act } from "@testing-library/react";
import { NodeWaitStatus } from "@/components/networks/install-command";

// The line under an install command: where the node is, why it will not
// come, and a hint when it is enrolled but CloudNet stays offline.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the wait line", () => {
  it.each([
    ["pending", false, "Waiting for the node to connect…"],
    ["pending", true, "The command ran out before the node connected. Ask for a new command."],
    ["enrolled", false, "The node connected and is starting CloudNet…"],
    ["online", false, "Node n1 is online."],
    ["revoked", false, "The node was revoked."],
    ["gone", false, "The node is no longer in this network."],
    ["lost", false, "You no longer have access to this network."],
  ] as const)("says %s (expired %s)", (state, expired, text) => {
    render(<NodeWaitStatus state={state} nodeName="n1" expired={expired} />);
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.getByText(text).closest("[aria-live]")).toBeTruthy();
  });

  it("adds a hint after three minutes of enrolled, and not before, and not for other states", () => {
    vi.useFakeTimers();
    const { rerender } = render(<NodeWaitStatus state="enrolled" nodeName="n1" expired={false} />);
    act(() => void vi.advanceTimersByTime(2 * 60_000));
    expect(screen.queryByText(/is not online yet/)).toBeNull();
    act(() => void vi.advanceTimersByTime(61_000));
    expect(screen.getByText(/CloudNet is not online yet/)).toBeTruthy();
    rerender(<NodeWaitStatus state="online" nodeName="n1" expired={false} />);
    expect(screen.queryByText(/CloudNet is not online yet/)).toBeNull();
  });
});
