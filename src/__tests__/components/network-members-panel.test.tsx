// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import { NetworkMembersPanel } from "@/components/networks/network-members-panel";

// The Members tab: the owner first, without controls; members with a role
// select and Remove only for who may change them; Add searches users.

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

const OWNER = { userId: "65f00000000000000000000a", username: "olga" };
const VIEWER = { userId: "65f00000000000000000000b", username: "vera", role: "viewer", addedAt: new Date().toISOString() };

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
let calls: { key: string; body?: unknown }[];
let canManage: boolean;
let members: unknown[];

beforeEach(() => {
  calls = [];
  canManage = true;
  members = [VIEWER];
  replace.mockReset();
  routes = {
    "GET /api/networks/lobby/members": () => ({ status: 200, body: { owner: OWNER, members, canManage } }),
  };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[key];
    const { status, body } = route ? route(init) : { status: 404, body: { error: "Not found" } };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => cleanup());

describe("the Members tab", () => {
  it("shows no select, Remove or Add without canManage", async () => {
    canManage = false;
    render(<NetworkMembersPanel networkKey="lobby" />);
    await screen.findByText("vera");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Add member/ })).toBeNull();
  });

  it("shows the owner first, with no controls", async () => {
    render(<NetworkMembersPanel networkKey="lobby" />);
    await screen.findByText("vera");
    const rows = screen.getAllByText(/olga|vera/).map((e) => e.textContent);
    expect(rows).toEqual(["olga", "vera"]);
    const ownerCard = screen.getByText("olga").closest("div.flex")!.parentElement!;
    expect(within(ownerCard).queryByRole("combobox")).toBeNull();
    expect(within(ownerCard).queryByRole("button")).toBeNull();
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
  });

  it("changes a role through PATCH", async () => {
    routes[`PATCH /api/networks/lobby/members/${VIEWER.userId}`] = () => ({
      status: 200,
      body: { ...VIEWER, role: "manager" },
    });
    render(<NetworkMembersPanel networkKey="lobby" />);
    await screen.findByText("vera");
    fireEvent.change(screen.getByRole("combobox", { name: "Role of vera" }), { target: { value: "manager" } });
    await waitFor(() =>
      expect(calls.find((c) => c.key === `PATCH /api/networks/lobby/members/${VIEWER.userId}`)?.body).toEqual({
        role: "manager",
      }),
    );
  });

  it("asks before it removes, then DELETEs", async () => {
    routes[`DELETE /api/networks/lobby/members/${VIEWER.userId}`] = () => {
      members = [];
      return { status: 204, body: null };
    };
    render(<NetworkMembersPanel networkKey="lobby" />);
    await screen.findByText("vera");
    fireEvent.click(screen.getByRole("button", { name: "Remove vera" }));
    expect(calls.some((c) => c.key.startsWith("DELETE"))).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(calls.some((c) => c.key === `DELETE /api/networks/lobby/members/${VIEWER.userId}`)).toBe(true));
    await waitFor(() => expect(screen.queryByText("vera")).toBeNull());
  });

  it("goes back to the list when it is not in the network any more", async () => {
    routes["GET /api/networks/lobby/members"] = () => ({ status: 404, body: { error: "Network not found" } });
    render(<NetworkMembersPanel networkKey="lobby" />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/networks"));
  });

  it("adds a member found by search, as viewer unless chosen otherwise", async () => {
    routes["GET /api/networks/lobby/user-search?q=car"] = () => ({
      status: 200,
      body: { users: [{ _id: "65f00000000000000000000c", username: "carl" }] },
    });
    routes["POST /api/networks/lobby/members"] = () => ({
      status: 201,
      body: { userId: "65f00000000000000000000c", username: "carl", role: "viewer", addedAt: new Date().toISOString() },
    });
    render(<NetworkMembersPanel networkKey="lobby" />);
    await screen.findByText("vera");
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    fireEvent.change(screen.getByLabelText("Search for a username…"), { target: { value: "car" } });
    fireEvent.click(await screen.findByRole("button", { name: "carl" }));
    fireEvent.click(screen.getByRole("button", { name: "Add carl as Viewer" }));
    await screen.findByText("carl");
    expect(calls.find((c) => c.key === "POST /api/networks/lobby/members")?.body).toEqual({
      userId: "65f00000000000000000000c",
      role: "viewer",
    });
  });

  it("says with the roles that may place plugins that those are code, to who gives them", async () => {
    render(<NetworkMembersPanel networkKey="lobby" />);
    expect(await screen.findByText(/a plugin runs as code on the nodes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText(/runs as code/)).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Role"), { target: { value: "manager" } });
    expect(within(dialog).getByText(/runs as code/)).toBeTruthy();
  });

  it("says ALREADY_MEMBER in words", async () => {
    routes["GET /api/networks/lobby/user-search?q=car"] = () => ({
      status: 200,
      body: { users: [{ _id: "65f00000000000000000000c", username: "carl" }] },
    });
    routes["POST /api/networks/lobby/members"] = () => ({
      status: 409,
      body: { error: "This user is a member already", code: "ALREADY_MEMBER" },
    });
    render(<NetworkMembersPanel networkKey="lobby" />);
    await screen.findByText("vera");
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    fireEvent.change(screen.getByLabelText("Search for a username…"), { target: { value: "car" } });
    fireEvent.click(await screen.findByRole("button", { name: "carl" }));
    fireEvent.click(screen.getByRole("button", { name: /Add carl as/ }));
    await screen.findByText("This user is a member of the network already.");
  });

  it("loads the list again when a member was changed meanwhile", async () => {
    routes[`PATCH /api/networks/lobby/members/${VIEWER.userId}`] = () => ({
      status: 409,
      body: { error: "The member was changed meanwhile", code: "MEMBER_CHANGED" },
    });
    render(<NetworkMembersPanel networkKey="lobby" />);
    await screen.findByText("vera");
    const before = calls.filter((c) => c.key === "GET /api/networks/lobby/members").length;
    fireEvent.change(screen.getByRole("combobox", { name: "Role of vera" }), { target: { value: "admin" } });
    await screen.findByText("Someone else changed this member meanwhile. The list is loaded again.");
    await waitFor(() => expect(calls.filter((c) => c.key === "GET /api/networks/lobby/members").length).toBe(before + 1));
  });

  it("loads the list again after a change, so the controls follow the user's own right", async () => {
    routes[`PATCH /api/networks/lobby/members/${VIEWER.userId}`] = () => {
      canManage = false;
      return { status: 200, body: { ...VIEWER, role: "manager" } };
    };
    render(<NetworkMembersPanel networkKey="lobby" />);
    await screen.findByText("vera");
    fireEvent.change(screen.getByRole("combobox", { name: "Role of vera" }), { target: { value: "manager" } });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
  });

  it("goes back to the list when a change finds the network gone", async () => {
    routes[`DELETE /api/networks/lobby/members/${VIEWER.userId}`] = () => ({
      status: 404,
      body: { error: "Network not found", code: "NETWORK_NOT_FOUND" },
    });
    render(<NetworkMembersPanel networkKey="lobby" />);
    await screen.findByText("vera");
    fireEvent.click(screen.getByRole("button", { name: "Remove vera" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/networks"));
  });

  it("does not offer people who are members already, and asks the network's own search", async () => {
    routes["GET /api/networks/lobby/user-search?q=ve"] = () => ({
      status: 200,
      body: { users: [{ _id: VIEWER.userId, username: "vera" }, { _id: "65f00000000000000000000d", username: "dave" }] },
    });
    render(<NetworkMembersPanel networkKey="lobby" />);
    await screen.findByText("vera");
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    fireEvent.change(screen.getByLabelText("Search for a username…"), { target: { value: "ve" } });
    await screen.findByRole("button", { name: "dave" });
    expect(screen.queryByRole("button", { name: "vera" })).toBeNull();
  });
});
