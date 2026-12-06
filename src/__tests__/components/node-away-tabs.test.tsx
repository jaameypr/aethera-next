// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import type { ReactNode } from "react";

// A server whose node cannot be reached: no console command, and nothing in
// its settings is changed (port, memory, start with the host, delete),
// except that the server of a node that was revoked can still be deleted.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/hooks/use-server-logs", () => ({
  useServerLogs: () => ({ logs: [], connected: false, loading: false, reload: vi.fn() }),
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: ReactNode }) => <>{children}</>,
  DialogTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DialogContent: () => null,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import { ConsoleTab } from "@/components/servers/tabs/ConsoleTab";
import { SettingsTab } from "@/components/servers/tabs/SettingsTab";

const SERVER = {
  _id: "s1",
  name: "Survival",
  status: "running",
  port: 25565,
  memory: 4096,
  version: "1.21.4",
  startOnBoot: false,
};
const live = (hostReachable: boolean | undefined) => ({
  status: "running" as const,
  restartPending: false,
  refresh: vi.fn(),
  hostReachable,
});

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterEach(() => cleanup());

describe("the console of a server", () => {
  it("takes no command while its node cannot be reached, and says why", () => {
    render(<ConsoleTab serverId="s1" projectKey="proj" serverStatus="running" hostReachable={false} />);
    const input = screen.getByPlaceholderText("Not available while the node cannot be reached") as HTMLInputElement;
    expect(input.disabled).toBe(true);
  });

  it("takes commands when its node is there, as on this machine", () => {
    render(<ConsoleTab serverId="s1" projectKey="proj" serverStatus="running" hostReachable />);
    expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(false);
    cleanup();
    render(<ConsoleTab serverId="s1" projectKey="proj" serverStatus="running" />);
    expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(false);
  });
});

describe("the settings of a server", () => {
  // Port, memory, start with the host, and the button that saves them.
  const fields = () => [
    document.getElementById("s-port")!,
    document.getElementById("s-memory")!,
    document.getElementById("s-startOnBoot")!,
    screen.getByRole("button", { name: /Save/ }),
  ];
  /** Disabled itself or by its fieldset, as the browser takes it. */
  const off = (el: Element) => el.matches(":disabled");
  const deleteButton = () => screen.getByRole("button", { name: /Delete Server/ }) as HTMLButtonElement;

  it("change nothing while its node cannot be reached, delete included", () => {
    render(<SettingsTab server={SERVER} projectKey="proj" live={live(false)} />);
    expect(screen.getByText("Not available while the node cannot be reached")).toBeTruthy();
    for (const field of fields()) expect(off(field)).toBe(true);
    expect(deleteButton().disabled).toBe(true);
  });

  it("of a revoked node can still be deleted", () => {
    render(<SettingsTab server={SERVER} projectKey="proj" live={live(false)} hostRemoved />);
    expect(deleteButton().disabled).toBe(false);
    for (const field of fields()) expect(off(field)).toBe(true);
  });

  it("can all be changed when the node is there, as on this machine", () => {
    render(<SettingsTab server={SERVER} projectKey="proj" live={live(undefined)} />);
    for (const field of fields()) expect(off(field)).toBe(false);
    expect(deleteButton().disabled).toBe(false);
  });
});
