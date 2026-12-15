// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { NetworkSettingsForm } from "@/components/networks/network-settings-form";

// The Settings tab: name and description, the key and the CloudNet version
// shown read-only (deleting is delete-network-section.test.tsx).

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, replace: vi.fn(), push: vi.fn() }) }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
let calls: { key: string; body?: unknown }[];

beforeEach(() => {
  calls = [];
  refresh.mockReset();
  routes = {};
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[key];
    const { status, body } = route ? route(init) : { status: 404, body: { error: "Not found" } };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => cleanup());

const render1 = () =>
  render(<NetworkSettingsForm networkKey="lobby" name="Lobby" description="" cloudnetVersion="4.0.0-RC17" />);

describe("the Settings tab", () => {
  it("saves name and description through PATCH", async () => {
    routes["PATCH /api/networks/lobby"] = () => ({ status: 200, body: { name: "New", description: "d" } });
    render1();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "d" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.find((c) => c.key === "PATCH /api/networks/lobby")?.body).toEqual({ name: "New", description: "d" }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it("refuses 501 characters with the field error, and sends nothing", () => {
    render1();
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "x".repeat(501) } });
    expect(screen.getByText("A description has at most 500 characters.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(screen.getByLabelText("Description").closest("form")!);
    expect(calls).toHaveLength(0);
  });

  it("shows the key and the CloudNet version read-only, and offers no delete", () => {
    render1();
    expect(screen.getByText("lobby")).toBeTruthy();
    expect(screen.getByText("4.0.0-RC17")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
  });

  it("says a network that was changed meanwhile in words", async () => {
    routes["PATCH /api/networks/lobby"] = () => ({ status: 409, body: { error: "x", code: "NETWORK_CHANGED" } });
    render1();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Someone else changed this network meanwhile. Reload the page and try again.");
  });
});
