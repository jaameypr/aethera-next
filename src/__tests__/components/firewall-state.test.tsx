// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { FIREWALL_SHOWN_MAX, FirewallLine, openPorts } from "@/components/admin/firewall-state";
import type { FirewallState } from "@/host/types";

// The firewall line of a node: on with its open ports (SSH first), off, and
// the sync's last error on a line of its own.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

afterEach(() => cleanup());

const state = (over: Partial<FirewallState> = {}): FirewallState => ({
  on: true,
  ports: [
    { port: 25565, proto: "tcp" },
    { port: 19132, proto: "udp" },
  ],
  sshPorts: [22],
  appliedAt: "2026-12-13T10:00:00Z",
  error: null,
  ...over,
});

describe("the firewall line", () => {
  it("shows on with SSH first: 'Firewall: on — open: 22/tcp, 25565/tcp, 19132/udp'", () => {
    const { container } = render(<FirewallLine state={state()} />);
    expect(container.textContent).toBe("Firewall: on — open: 22/tcp, 25565/tcp, 19132/udp");
    // A port that is SSH's and the list's is named once, in SSH's place.
    expect(openPorts(state({ sshPorts: [22, 2222], ports: [{ port: 22, proto: "tcp" }, { port: 22, proto: "udp" }] }))).toEqual([
      "22/tcp",
      "2222/tcp",
      "22/udp",
    ]);
  });

  it("shows 12 ports and 'and 3 more' for 15", () => {
    expect(FIREWALL_SHOWN_MAX).toBe(12);
    const ports = Array.from({ length: 14 }, (_, i) => ({ port: 30000 + i, proto: "tcp" as const }));
    const { container } = render(<FirewallLine state={state({ ports })} />);
    const shown = ["22/tcp", ...ports.slice(0, 11).map((p) => `${p.port}/tcp`)].join(", ");
    expect(container.textContent).toBe(`Firewall: on — open: ${shown} and 3 more`);
    expect(container.textContent).not.toContain("30011/tcp");

    cleanup();
    const twelve = render(<FirewallLine state={state({ ports: ports.slice(0, 11) })} />);
    expect(twelve.container.textContent).not.toContain("more");
    expect(twelve.container.textContent).toContain("30010/tcp");
  });

  it("shows off", () => {
    const { container } = render(<FirewallLine state={state({ on: false, ports: [], sshPorts: [], appliedAt: null })} />);
    expect(container.textContent).toBe("Firewall: off");
  });

  it("shows the sync's error as text on a second line", () => {
    const { container } = render(<FirewallLine state={state({ error: "<b>x</b>" })} />);
    const failed = screen.getByText("The firewall's last change failed: <b>x</b>");
    expect(failed).toBeTruthy();
    expect(container.querySelector("b")).toBeNull();
    expect(screen.getByText("Firewall: on — open: 22/tcp, 25565/tcp, 19132/udp")).not.toBe(failed);

    cleanup();
    render(<FirewallLine state={state({ on: false, ports: [], error: "ports.json has more than 512 entries" })} />);
    expect(screen.getByText("Firewall: off")).toBeTruthy();
    expect(screen.getByText("The firewall's last change failed: ports.json has more than 512 entries")).toBeTruthy();
  });
});
