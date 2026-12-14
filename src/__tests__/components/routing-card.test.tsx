// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, act } from "@testing-library/react";
import { AdminDashboardClient } from "@/components/admin/admin-dashboard";

// Admin → System: the routing card for the panel's own machine.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("@/components/admin/SystemMetricsCharts", () => ({ default: () => <div data-testid="system-charts" /> }));
vi.mock("@/components/ui/animated-counter", () => ({
  AnimatedCounter: ({ value }: { value: number }) => <span>{value}</span>,
}));

const DATA = {
  docker: null,
  memory: { total: 8 * 2 ** 30, free: 4 * 2 ** 30, used: 4 * 2 ** 30 },
  containers: [],
  containerCount: { total: 0, running: 0 },
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function answer(body: unknown) {
  globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }) as Response) as unknown as typeof fetch;
}

describe("the routing card of Admin → System", () => {
  it("shows the domain field and the router for this machine", async () => {
    answer({
      domain: "mc.example.com",
      routing: "on",
      online: true,
      localHostOff: false,
      state: { router: "running", current: true, startedAt: 1, detail: null, routes: [{ name: "a", live: true }], networks: 1 },
    });
    render(<AdminDashboardClient data={DATA} canManageNodes />);
    expect(screen.getByText("Routing on this machine")).toBeTruthy();
    expect(screen.getByText("Players reach servers on this machine by name on port 25565.")).toBeTruthy();
    await screen.findByText("Router runs · 1 addresses");
    expect((screen.getByLabelText("Players' domain") as HTMLInputElement).value).toBe("mc.example.com");
  });

  it("shows the hint when this machine's servers run on its node", async () => {
    answer({ domain: null, routing: "off", online: false, localHostOff: true, state: null });
    render(<AdminDashboardClient data={DATA} canManageNodes />);
    await screen.findByText("This machine's servers run on its node. Set the players' domain there.");
    expect(screen.queryByLabelText("Players' domain")).toBeNull();
  });

  it("is not there without nodes.manage", () => {
    render(<AdminDashboardClient data={DATA} />);
    expect(screen.queryByText("Routing on this machine")).toBeNull();
  });

  describe("the DNS record", () => {
    const VIEW = {
      domain: "mc.example.com",
      routing: "on",
      online: true,
      localHostOff: false,
      state: { router: "running", current: true, startedAt: 1, detail: null, routes: [], networks: 1 },
    };
    function routed(dnsAnswer: unknown) {
      const calls: { url: string; body: Record<string, unknown> | null }[] = [];
      globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        const body = url.includes("dns-check") ? dnsAnswer : VIEW;
        return { ok: true, status: 200, json: async () => body } as Response;
      }) as unknown as typeof fetch;
      return calls;
    }

    it("never uses the address the browser is on (S-I1)", async () => {
      const calls = routed({ result: "ok", name: "aethera-check-ab.mc.example.com", ips: ["203.0.113.5"] });
      render(<AdminDashboardClient data={DATA} canManageNodes />);
      await screen.findByText(/points to 203\.0\.113\.5/);
      // jsdom's hostname is "localhost": it must be nowhere.
      expect(document.body.textContent).not.toContain("localhost");
      expect(document.body.textContent).toContain("*.mc.example.com  A  this machine's public IP");
      const check = calls.find((c) => c.url.includes("dns-check"));
      expect(check?.body).toEqual({ domain: "mc.example.com", address: null });
      // Nothing to compare with: no claim that the record works.
      expect(document.body.textContent).not.toContain("The record works");
      expect(screen.getByTestId("dns-hint").textContent).toBe("aethera-check-ab.mc.example.com points to 203.0.113.5.");
    });

    it("builds the record from the typed address and compares it", async () => {
      const calls = routed({ result: "elsewhere", name: "aethera-check-ab.mc.example.com", ips: ["203.0.113.5"] });
      render(<AdminDashboardClient data={DATA} canManageNodes />);
      await screen.findByText(/points to 203\.0\.113\.5/);
      fireEvent.change(screen.getByLabelText("This machine's public IP (optional)"), { target: { value: "198.51.100.7" } });
      await waitFor(() => expect(document.body.textContent).toContain("*.mc.example.com  A  198.51.100.7"));
      await waitFor(
        () => expect(calls.some((c) => c.url.includes("dns-check") && c.body?.address === "198.51.100.7")).toBe(true),
        { timeout: 3000 },
      );
      await waitFor(() => expect(screen.getByTestId("dns-hint").textContent).toContain("not to this node (198.51.100.7)"), {
        timeout: 3000,
      });
    });

    it("says only that the name resolves to a non-public address, with no address (#94)", async () => {
      routed({ result: "private", name: "aethera-check-ab.mc.example.com", ips: [] });
      render(<AdminDashboardClient data={DATA} canManageNodes />);
      await waitFor(() =>
        expect(screen.getByTestId("dns-hint").textContent).toBe("aethera-check-ab.mc.example.com resolves to a non-public address."),
      );
    });

    it("says why the panel did not look: too many checks, or a name it does not look up (#94)", async () => {
      for (const [code, text] of [
        ["DNS_CHECK_LIMIT", "Too many DNS checks. Try again in a minute."],
        ["DOMAIN_INTERNAL", "The panel does not look up IP addresses, names of a private network or its own names."],
      ]) {
        globalThis.fetch = vi.fn(async (url: string) => {
          if (url.includes("dns-check")) return { ok: false, status: code === "DNS_CHECK_LIMIT" ? 429 : 400, json: async () => ({ code }) } as Response;
          return { ok: true, status: 200, json: async () => VIEW } as Response;
        }) as unknown as typeof fetch;
        render(<AdminDashboardClient data={DATA} canManageNodes />);
        await waitFor(() => expect(screen.getByTestId("dns-hint").textContent).toBe(text));
        cleanup();
      }
    });

    it("shows no record before the domain is valid (S-M1)", async () => {
      routed({ result: "unresolved", name: "x.mc.example.com", ips: [] });
      render(<AdminDashboardClient data={DATA} canManageNodes />);
      await screen.findByText(/Create this DNS record/);
      fireEvent.change(screen.getByLabelText("Players' domain"), { target: { value: "bücher.de" } });
      expect(screen.queryByText(/Create this DNS record/)).toBeNull();
      fireEvent.change(screen.getByLabelText("Players' domain"), { target: { value: "Node1.MC.example.com." } });
      expect(document.body.textContent).toContain("*.node1.mc.example.com  A  ");
    });
  });
});

describe("Admin → System for someone who may manage nodes only", () => {
  it("shows the routing card and none of the system's cards, and asks nothing of the system", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const urls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string) => {
      urls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({ domain: null, routing: "off", online: true, localHostOff: false, state: null }),
      } as Response;
    }) as unknown as typeof fetch;

    render(<AdminDashboardClient data={null} canViewSystem={false} canManageNodes />);

    expect(screen.getByTestId("routing-card")).toBeTruthy();
    await screen.findByLabelText("Players' domain");
    for (const text of ["Containers", "Docker Daemon", "Docker Status", "Memory", "Active Streams", "Hosts"]) {
      expect(screen.queryByText(text)).toBeNull();
    }
    expect(screen.queryByTestId("system-charts")).toBeNull();
    expect(screen.queryByTestId("move-panel-card")).toBeNull();
    expect(screen.queryByTestId("shared-folders-card")).toBeNull();
    expect(screen.queryAllByTestId("host-row")).toHaveLength(0);

    // The system's own refresh (every 10 s) is not started: it would be refused anyway.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(urls.filter((u) => u.startsWith("/api/admin/system"))).toEqual([]);
  });

  it("still shows every card to a system admin", () => {
    answer({ domain: null, routing: "off", online: true, localHostOff: false, state: null });
    render(<AdminDashboardClient data={DATA} canManageNodes canMovePanel />);
    expect(screen.getByTestId("routing-card")).toBeTruthy();
    expect(screen.getByTestId("system-charts")).toBeTruthy();
    expect(screen.getByText("Memory")).toBeTruthy();
    expect(screen.getByTestId("move-panel-card")).toBeTruthy();
  });
});

describe("a change of the players' domain", () => {
  const VIEW = {
    domain: "mc.example.com",
    routing: "on",
    online: true,
    localHostOff: false,
    state: { router: "running", current: true, startedAt: 1, detail: null, routes: [], networks: 1 },
  };
  type Call = { method: string; url: string; body: unknown };

  function routes(preview: { status: number; body: unknown }) {
    const calls: Call[] = [];
    const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as Response;
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      if (String(url).includes("dns-check")) return reply(200, { result: "unresolved", name: "x", ips: [] });
      if (url === "/api/admin/routing/preview") return reply(preview.status, preview.body);
      if (method === "PATCH") return reply(200, { domain: "new.example.com", changedAddresses: 2 });
      return reply(200, VIEW);
    }) as unknown as typeof fetch;
    return calls;
  }
  const patches = (calls: Call[]) => calls.filter((c) => c.method === "PATCH");
  const CONFIRM = "2 servers get a new address, and the old ones stop working. Change the domain?";

  async function typeAndSave(value: string) {
    fireEvent.change(await screen.findByLabelText("Players' domain"), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Save domain" }));
  }

  it("says how many servers get a new address before it saves, and saves once the admin confirms", async () => {
    const calls = routes({ status: 200, body: { domain: "new.example.com", changedAddresses: 2 } });
    render(<AdminDashboardClient data={DATA} canManageNodes />);
    await typeAndSave("new.example.com");

    await screen.findByText(CONFIRM);
    expect(calls.find((c) => c.url === "/api/admin/routing/preview")).toMatchObject({
      method: "POST",
      body: { host: "local", playersDomain: "new.example.com" },
    });
    expect(patches(calls)).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Change domain" }));
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]).toMatchObject({ url: "/api/admin/routing", body: { playersDomain: "new.example.com" } });
    await waitFor(() => expect(screen.queryByText(CONFIRM)).toBeNull());
  });

  it("saves nothing when the admin cancels", async () => {
    const calls = routes({ status: 200, body: { domain: "new.example.com", changedAddresses: 2 } });
    render(<AdminDashboardClient data={DATA} canManageNodes />);
    await typeAndSave("new.example.com");

    await screen.findByText(CONFIRM);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(CONFIRM)).toBeNull();
    expect(patches(calls)).toHaveLength(0);
  });

  it("asks again when the domain is changed while the question is open", async () => {
    const calls = routes({ status: 200, body: { domain: "new.example.com", changedAddresses: 2 } });
    render(<AdminDashboardClient data={DATA} canManageNodes />);
    await typeAndSave("new.example.com");

    await screen.findByText(CONFIRM);
    fireEvent.change(screen.getByLabelText("Players' domain"), { target: { value: "other.example.com" } });
    expect(screen.queryByText(CONFIRM)).toBeNull();
    expect(screen.queryByRole("button", { name: "Change domain" })).toBeNull();
    expect(patches(calls)).toHaveLength(0);
  });

  it("drops an answer about a domain the admin has typed past, and lets the new one be saved", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const calls = routes({ status: 200, body: { domain: "new.example.com", changedAddresses: 2 } });
    const answerOf = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/routing/preview") await held;
      return answerOf(url, init);
    }) as unknown as typeof fetch;
    render(<AdminDashboardClient data={DATA} canManageNodes />);
    await typeAndSave("new.example.com");

    fireEvent.change(screen.getByLabelText("Players' domain"), { target: { value: "other.example.com" } });
    await act(async () => release());

    expect(screen.queryByText(CONFIRM)).toBeNull();
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Save domain" }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(patches(calls)).toHaveLength(0);
  });

  it("saves at once when no server gets a new address", async () => {
    const calls = routes({ status: 200, body: { domain: "new.example.com", changedAddresses: 0 } });
    render(<AdminDashboardClient data={DATA} canManageNodes />);
    await typeAndSave("new.example.com");

    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(screen.queryByRole("button", { name: "Change domain" })).toBeNull();
  });

  it("shows the refusal the save would give, and saves nothing", async () => {
    const calls = routes({ status: 409, body: { error: "server text", code: "DOMAIN_TAKEN" } });
    render(<AdminDashboardClient data={DATA} canManageNodes />);
    await typeAndSave("new.example.com");

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("Another host uses this domain, or one inside or around it."),
    );
    expect(patches(calls)).toHaveLength(0);
  });
});
