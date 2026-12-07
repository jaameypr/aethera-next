// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

// Design 6.5, "Log lines, file names, player names carrying script": what a
// server (and so a node) says is shown as the text it is. A console line, a
// log line and a player's name holding markup make no element and run no
// script. (File names: files-tab-names.test.tsx.)

const MARKUP = `<img src=x onerror="window.__ran=1"><b>bold</b><script>window.__ran=1</script>`;

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
}));

vi.mock("@/lib/hooks/use-server-logs", () => ({
  useServerLogs: () => ({
    logs: [
      { message: `[12:00:00] <Steve> ${MARKUP}`, stream: "stdout", timestamp: Date.now() },
      { message: MARKUP, stream: "stderr", timestamp: Date.now() },
    ],
    connected: true,
    loading: false,
    reload: vi.fn(),
    clear: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as { __ran?: number }).__ran;
});

function noMarkupMade(container: HTMLElement) {
  // Only the markup of the text: a player row has its own avatar image.
  expect(container.querySelector('img[src="x"], img[onerror], script, b')).toBeNull();
  expect((window as { __ran?: number }).__ran).toBeUndefined();
}

describe("what a server says, shown as text", () => {
  it("a console line", async () => {
    const { ConsoleTab } = await import("@/components/servers/tabs/ConsoleTab");
    const { container } = render(<ConsoleTab serverId="s1" projectKey="proj" serverStatus="running" />);
    expect(screen.getAllByText((text) => text.includes('<img src=x onerror="window.__ran=1">')).length).toBeGreaterThan(0);
    noMarkupMade(container);
  });

  it("a log line", async () => {
    const { ServerLogsTab } = await import("@/components/servers/ServerLogsTab");
    const { container } = render(<ServerLogsTab serverId="s1" serverStatus="running" />);
    expect(screen.getAllByText((text) => text.includes("<script>window.__ran=1</script>")).length).toBeGreaterThan(0);
    noMarkupMade(container);
  });

  it("a player's name", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          running: true,
          whitelistEnabled: true,
          whitelist: [{ uuid: "uuid-1", name: MARKUP }],
          ops: [{ uuid: "uuid-2", name: `<b>op</b>`, level: 4 }],
        }),
      }),
    );
    const { PlayersTab } = await import("@/components/servers/tabs/PlayersTab");
    const { container } = render(<PlayersTab serverId="s1" serverStatus="running" />);
    expect(await screen.findByText(MARKUP)).toBeTruthy();
    expect(screen.getByText("<b>op</b>")).toBeTruthy();
    noMarkupMade(container);
  });
});
