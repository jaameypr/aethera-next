// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { DeleteNetworkSection } from "@/components/networks/delete-network-section";

// Deleting a network at the end of its Settings tab (#65): what is in the
// way, then its name typed, with the uninstall commands beside it.

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace, refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

let deletion: Record<string, unknown>;
let answer: { status: number; body: unknown };
let calls: { key: string; body?: unknown }[];

beforeEach(() => {
  replace.mockReset();
  calls = [];
  answer = { status: 200, body: { ok: true } };
  deletion = {
    allowed: true,
    inTheWay: [],
    members: 3,
    revoked: ["lobby-1"],
    uninstall: { keep: "curl x | sudo bash -s -- --uninstall", purge: "curl x | sudo bash -s -- --uninstall --purge" },
  };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const { status, body } = key === "GET /api/networks/lobby/deletion" ? { status: 200, body: deletion } : answer;
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});
afterEach(() => cleanup());

const show = (canManageNodes = true) =>
  render(<DeleteNetworkSection networkKey="lobby" networkName="Lobby net" canManageNodes={canManageNodes} />);
const open = () => screen.getByRole("button", { name: "Delete network" }) as HTMLButtonElement;
const deletes = () => calls.filter((c) => c.key.startsWith("DELETE"));

describe("deleting a network", () => {
  it("names the nodes in the way, with the way to them, and cannot be begun", async () => {
    deletion = { ...deletion, inTheWay: [{ name: "lobby-1", state: "active" }, { name: "lobby-2", state: "pending" }] };
    show();
    await screen.findByText("lobby-1");
    expect(screen.getByText("lobby-2")).toBeTruthy();
    expect(screen.getByRole("link").getAttribute("href")).toBe("/networks/lobby/nodes");
    expect(open().disabled).toBe(true);
  });

  it("does not send an owner who may not revoke nodes to the Nodes tab to do it", async () => {
    deletion = { ...deletion, inTheWay: [{ name: "lobby-1", state: "active" }] };
    show(false);
    await screen.findByText("lobby-1");
    expect(screen.getByText(/Ask someone who holds the node permission to revoke them/)).toBeTruthy();
    expect(screen.queryByText(/Revoke them in the Nodes tab/)).toBeNull();
    expect(open().disabled).toBe(true);
  });

  it("is its owner's: another admin reads so, and not what the owner would have to do first", async () => {
    deletion = { ...deletion, allowed: false, inTheWay: [{ name: "lobby-1", state: "active" }] };
    show();
    await screen.findByText(/Only the owner of the network/);
    expect(screen.queryByText("lobby-1")).toBeNull();
    expect(open().disabled).toBe(true);
  });

  it("asks for the name, shows the uninstall commands, and goes to the list afterwards", async () => {
    show();
    await waitFor(() => expect(open().disabled).toBe(false));
    fireEvent.click(open());
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("3 members");
    expect(screen.getByText("curl x | sudo bash -s -- --uninstall --purge")).toBeTruthy();
    const submit = screen.getByRole("button", { name: "Delete for good" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const name = screen.getByRole("textbox");
    fireEvent.change(name, { target: { value: "lobby net" } });
    expect(submit.disabled).toBe(true);
    fireEvent.submit(name.closest("form")!);
    expect(deletes()).toEqual([]);
    fireEvent.change(name, { target: { value: "Lobby net" } });
    fireEvent.submit(name.closest("form")!);
    await waitFor(() => expect(deletes()).toEqual([{ key: "DELETE /api/networks/lobby", body: { confirm: "Lobby net" } }]));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/networks"));
  });

  it("shows why it was refused, and asks again what is in the way", async () => {
    answer = { status: 409, body: { code: "NETWORK_HAS_NODES", error: "raw" } };
    show();
    await waitFor(() => expect(open().disabled).toBe(false));
    fireEvent.click(open());
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Lobby net" } });
    fireEvent.submit(screen.getByRole("textbox").closest("form")!);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Nodes are still in this network/);
    await waitFor(() => expect(calls.filter((c) => c.key.endsWith("/deletion"))).toHaveLength(2));
    expect(replace).not.toHaveBeenCalled();
  });
});
