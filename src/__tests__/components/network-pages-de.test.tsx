// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { NetworkWizard } from "@/components/networks/network-wizard";
import { NetworkNodesPanel } from "@/components/networks/network-nodes-panel";

// The pages in German: the texts are in the user's language, with "du", and
// a refusal is said in words, not as its code or in English.

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("de"));
  return { useLocale: () => ({ locale: "de", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

let routes: Record<string, () => { status: number; body: unknown }>;

beforeEach(() => {
  routes = {};
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const route = routes[`${init?.method ?? "GET"} ${String(input)}`];
    const { status, body } = route ? route() : { status: 404, body: { error: "Not found" } };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});
afterEach(() => cleanup());

describe("the network pages in German", () => {
  it("says the wizard and a taken key in German", async () => {
    routes["POST /api/networks"] = () => ({ status: 409, body: { error: "A network with this key exists", code: "NETWORK_KEY_TAKEN" } });
    render(<NetworkWizard canAddNode setup={{ ready: true }} />);
    expect(screen.getByLabelText("Name")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lobby Net" } });
    fireEvent.click(screen.getByRole("button", { name: "Netzwerk erstellen" }));
    await screen.findByText("Ein Netzwerk mit diesem Key gibt es schon. Wähl einen anderen Key.");
  });

  it("says a reserved key in German", () => {
    render(<NetworkWizard canAddNode setup={{ ready: true }} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
    expect(screen.getByText(/„new“ ist für eine Seite des Panels reserviert/)).toBeTruthy();
  });

  it("says the Nodes tab, its states and the rows' buttons in German", async () => {
    routes["GET /api/networks/lobby/nodes"] = () => ({
      status: 200,
      body: {
        nodes: [
          { id: "65f0000000000000000000a1", name: "lobby-1", state: "active", online: true, cloudnetVersion: "4.0.0-RC17" },
          { id: "65f0000000000000000000a2", name: "lobby-2", state: "pending", online: false, cloudnetVersion: null },
        ],
        canManage: true,
        setup: { ready: true },
      },
    });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    expect(screen.getByText("Wartet auf Installation")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Node hinzufügen" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Neuer Befehl lobby-2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Widerrufen lobby-1" })).toBeTruthy();
  });
});
