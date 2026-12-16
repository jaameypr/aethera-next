// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { AdminDashboardClient } from "@/components/admin/admin-dashboard";

// Admin → System: the card of the routing limits per project (issue #94), for admin.system.

const lang = vi.hoisted(() => ({ locale: "en" as "en" | "de" }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const ts = { en: i18n.buildT(i18n.getTranslations("en")), de: i18n.buildT(i18n.getTranslations("de")) };
  return { useLocale: () => ({ locale: lang.locale, t: ts[lang.locale], setLocale: vi.fn(), isPending: false }) };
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
  lang.locale = "en";
});

/** The panel's answers: the limits, and what a save answers. */
function panel(save: (body: Record<string, unknown>) => { status: number; body: unknown }) {
  const calls: { url: string; method: string; body: Record<string, unknown> | null }[] = [];
  globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), method: init?.method ?? "GET", body });
    if (String(url).includes("/api/admin/routing/limits") && init?.method === "PATCH") {
      const answer = save(body);
      return { ok: answer.status < 400, status: answer.status, json: async () => answer.body } as Response;
    }
    if (String(url).includes("/api/admin/routing/limits")) {
      return { ok: true, status: 200, json: async () => ({ quota: 20, holdHours: 24, quotaMax: 1000, holdHoursMax: 720 }) } as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  }) as unknown as typeof fetch;
  return calls;
}

describe("the routing limits card", () => {
  it("is shown to admin.system with the limits in force, and not to who only sees the system", async () => {
    panel(() => ({ status: 200, body: {} }));
    render(<AdminDashboardClient data={DATA} canMovePanel />);
    expect(((await screen.findByLabelText("Names per project and host")) as HTMLInputElement).value).toBe("20");
    expect((screen.getByLabelText("Hold a name given up (hours)") as HTMLInputElement).value).toBe("24");
    expect(screen.getByText(/0 to 1000\. With 0 no project/)).toBeTruthy();
    cleanup();

    const calls = panel(() => ({ status: 200, body: {} }));
    render(<AdminDashboardClient data={DATA} />);
    expect(screen.queryByTestId("route-limits-card")).toBeNull();
    expect(calls.some((c) => c.url.includes("/limits"))).toBe(false);
  });

  it("saves whole numbers within the caps, and shows what the panel stored", async () => {
    const calls = panel((body) => ({ status: 200, body: { ...body, quotaMax: 1000, holdHoursMax: 720 } }));
    render(<AdminDashboardClient data={DATA} canMovePanel />);
    const quota = (await screen.findByLabelText("Names per project and host")) as HTMLInputElement;
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(quota, { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText("Hold a name given up (hours)"), { target: { value: "0" } });
    fireEvent.click(save);
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ quota: 5, holdHours: 0 });
    await waitFor(() => expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true));
  });

  it("does not send a negative, broken or too large number, and says why", async () => {
    const calls = panel(() => ({ status: 200, body: {} }));
    render(<AdminDashboardClient data={DATA} canMovePanel />);
    const quota = await screen.findByLabelText("Names per project and host");
    for (const value of ["-1", "2.5", "1001", ""]) {
      fireEvent.change(quota, { target: { value } });
      expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled, value).toBe(true);
      expect(screen.getByText("Enter whole numbers within the limits shown.")).toBeTruthy();
    }
    fireEvent.change(quota, { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText("Hold a name given up (hours)"), { target: { value: "721" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("shows the panel's refusal in the user's words", async () => {
    panel(() => ({ status: 400, body: { error: "The quota is…", code: "ROUTE_LIMIT_INVALID" } }));
    render(<AdminDashboardClient data={DATA} canMovePanel />);
    fireEvent.change(await screen.findByLabelText("Names per project and host"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Enter whole numbers within the limits shown.");
  });
});

describe("the held names on the routing limits card (#94)", () => {
  it("says whose a name is that a CloudNet network gave up (#64)", async () => {
    const hold = { host: "local", hostName: null, name: "lobby", projectKey: null, network: "Hub", until: "2026-12-15T12:00:00.000Z" };
    globalThis.fetch = vi.fn(async (url: string) =>
      ({
        ok: true,
        status: 200,
        json: async () => (String(url).endsWith("/holds") ? { holds: [hold] } : { quota: 20, holdHours: 24, quotaMax: 1000, holdHoursMax: 720 }),
      }) as Response) as unknown as typeof fetch;
    render(<AdminDashboardClient data={DATA} canMovePanel />);
    expect(await screen.findByText("Network Hub")).toBeTruthy();
    expect(screen.queryByText("A deleted project")).toBeNull();
  });

  it("lists the names held now and releases one with its button", async () => {
    let holds = [
      { host: "local", hostName: null, name: "lobby", projectKey: "alpha", until: "2026-12-15T12:00:00.000Z" },
      { host: "6b1f386bf9f500dd0b6c1bc2", hostName: "berlin", name: "arena", projectKey: null, until: "2026-12-16T12:00:00.000Z" },
    ];
    const calls: { url: string; method: string; body: unknown }[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url: String(url), method, body });
      if (String(url).endsWith("/holds") && method === "DELETE") {
        holds = holds.filter((h) => h.name !== (body as { name: string }).name);
        return { ok: true, status: 200, json: async () => ({ released: true }) } as Response;
      }
      if (String(url).endsWith("/holds")) return { ok: true, status: 200, json: async () => ({ holds }) } as Response;
      return { ok: true, status: 200, json: async () => ({ quota: 20, holdHours: 24, quotaMax: 1000, holdHoursMax: 720 }) } as Response;
    }) as unknown as typeof fetch;

    render(<AdminDashboardClient data={DATA} canMovePanel />);
    const list = await screen.findByTestId("route-holds");
    expect(list.textContent).toContain("lobby");
    expect(list.textContent).toContain("This machine");
    expect(list.textContent).toContain("alpha");
    expect(list.textContent).toContain("berlin");
    expect(list.textContent).toContain("A deleted project");

    fireEvent.click(screen.getByRole("button", { name: "Release lobby" }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
    expect(calls.find((c) => c.method === "DELETE")).toMatchObject({ url: "/api/admin/routing/holds", body: { host: "local", name: "lobby" } });
    await waitFor(() => expect(screen.getByTestId("route-holds").textContent).not.toContain("lobby"));
    expect(screen.getByTestId("route-holds").textContent).toContain("arena");
  });

  it("names each release button for its name the way the language puts it", async () => {
    globalThis.fetch = vi.fn(async (url: string) => {
      if (String(url).endsWith("/holds")) {
        const holds = [{ host: "local", hostName: null, name: "lobby", projectKey: "alpha", until: "2026-12-15T12:00:00.000Z" }];
        return { ok: true, status: 200, json: async () => ({ holds }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ quota: 20, holdHours: 24, quotaMax: 1000, holdHoursMax: 720 }) } as Response;
    }) as unknown as typeof fetch;
    lang.locale = "de";
    render(<AdminDashboardClient data={DATA} canMovePanel />);
    await screen.findByTestId("route-holds");
    expect(screen.getByRole("button", { name: "lobby freigeben" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Freigeben lobby" })).toBeNull();
  });

  it("says when no name is held", async () => {
    globalThis.fetch = vi.fn(async (url: string) => {
      if (String(url).endsWith("/holds")) return { ok: true, status: 200, json: async () => ({ holds: [] }) } as Response;
      return { ok: true, status: 200, json: async () => ({ quota: 20, holdHours: 24, quotaMax: 1000, holdHoursMax: 720 }) } as Response;
    }) as unknown as typeof fetch;
    render(<AdminDashboardClient data={DATA} canMovePanel />);
    expect((await screen.findByTestId("route-holds")).textContent).toContain("No names are held.");
  });
});
